/**
 * Durable worker records (T14359).
 *
 * A detached worker outlives the CLI call that spawned it, so the spawn
 * adapter's in-memory process map is gone by the next `cleo` call. Each
 * running worker is therefore persisted as a `tasks_agent_instances` row
 * (`agent_type = 'executor'`, `metadata_json.kind === 'worker'`) carrying its
 * task, adapter instance id, pid/pgid, worktree, lead mailbox, provider and
 * start time. The table is `local-only` (a pid means nothing on another
 * device) and is written only through this module, on the `getDb` chokepoint
 * handle.
 *
 * Every worker CLEO or Orca starts gets a record, whatever
 * `orchestrate.leadWorker.v1` says (T16366). A lead gets none.
 *
 * The record is written BEFORE the adapter spawns, under a pre-assigned
 * instance id, so a worker that dies at once still finds its record when its
 * exit hook runs. Completion is an event, never emitted at spawn. Primary
 * path: the worker runs `cleo orchestrate worker-exit` as its session ends
 * ({@link markWorkerExited}; the claude-code adapter installs it as a
 * `SessionEnd` hook, the other detached adapters run it from the shell around
 * the CLI).
 * Fallback for a worker that crashed before its hook ran:
 * {@link reconcileWorkerExits} probes each open record's pid (`cleo
 * orchestrate status` runs it). Both close the record with a compare-and-set
 * on `stopped_at`, and only the caller that closes it dispatches
 * SubagentStop, so it fires exactly once whichever path wins.
 *
 * @module orchestrate/worker-records
 * @packageDocumentation
 * @task T14359
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { uptime } from 'node:os';
import { isAbsolute } from 'node:path';
import type {
  AgentLifetime,
  AgentSuiteOwnership,
  TaskClaim,
  TaskStatus,
  WorkerReport,
} from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import {
  type OrcaAttempt,
  type OrcaReportDelivery,
  type OrcaWorkerReport,
  type OrcaWorkerSettlement,
  orcaAttemptSchema,
  orcaReportDeliverySchema,
  orcaWorkerReportSchema,
  orcaWorkerSettlementSchema,
} from '@cleocode/contracts/orca-execution.js';
import { and, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { generateAgentId } from '../agents/registry.js';
import { CleoError } from '../errors.js';
import { hooks } from '../hooks/registry.js';
import { getLogger } from '../logger.js';
import { releaseScratch } from '../paths.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { probePidLiveness } from '../store/pid-alive.js';
import { tasksAgentInstances } from '../store/schema/cleo-project/runtime.js';
import { tasksTasks } from '../store/schema/cleo-project/tasks-core.js';
import { readExecutorSnapshot } from '../store/session-store.js';
import { getDb } from '../store/sqlite.js';
import {
  claimClockNow,
  claimFromColumns,
  isLiveClaim,
  taskClaimLeaseMs,
} from '../store/task-claim.js';
import { processBoot, processPlace } from '../store/writer-lease.js';
import type { MbxReleaseProof } from './agentmbx.js';
import type { MailboxAttempt } from './lead-records.js';

/**
 * A fresh adapter instance id, assigned before spawn so the record and the
 * worker's exit hook share it. Only `[A-Za-z0-9-]`, so it is safe in a shell
 * hook command.
 *
 * @param providerId - Spawn provider id, used as the prefix.
 * @returns The instance id.
 */
export function newWorkerInstanceId(providerId: string): string {
  const prefix = providerId.replace(/[^A-Za-z0-9-]/g, '-');
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

/** A `tasks_agent_instances` row. */
type AgentInstanceRow = typeof tasksAgentInstances.$inferSelect;

/** What became of a stopped worker's mailbox (T16364). */
export interface WorkerMailboxEnd {
  /**
   * `released`: AgentMBX proved the release. `free`: nobody holds it. `held`: another session
   * holds it and it was left alone. `unconfirmed`: not known yet.
   */
  state: 'released' | 'free' | 'held' | 'unconfirmed';
  /** Why it is held or unconfirmed, or why the lead was not told. */
  reason?: string;
  /** Messages still in it; they stay there until the lead moves them. */
  unread?: number;
  /** Message that told the lead about them. */
  noticeId?: string;
  /** The claim being released, saved before the release is sent. */
  claim?: { cli: string; session: string; proof: MbxReleaseProof; attempt?: MailboxAttempt };
  /** How often it was checked; see {@link isWorkerMailboxOpen}. */
  checks: number;
  /** ISO time of the last check. */
  checkedAt: string;
}

/** Whether the lead was told that a worker has ended (T16372). */
export interface WorkerNotice {
  /**
   * `delivered`: AgentMBX stored the message. `unconfirmed`: it may or may not have arrived.
   * `skipped`: the start itself failed, and its caller got that answer.
   */
  state: 'delivered' | 'unconfirmed' | 'skipped';
  /** Id of the delivered message. */
  messageId?: string;
  /** Why it is unconfirmed. */
  reason?: string;
  /** How often it was sent, always with the same key; see {@link isWorkerNoticeOpen}. */
  checks: number;
  /** ISO time of the last send. */
  checkedAt: string;
}

/** The one final result of a worker (T16367); it stays on the record when the worker is gone. */
export interface WorkerResult {
  /** How the work ended. */
  status: WorkerExitStatus;
  /** `report`: the worker reported it itself. `derived`: it ended without a report. */
  source: 'report' | 'derived';
  /** ISO time it was stored. */
  recordedAt: string;
  /** What the worker reported; the text of an ingested Orca report is in {@link WorkerRecord.report}. */
  report?: WorkerReport;
  /** Manifest entry the report names. */
  manifestId?: string;
}

/** Who started a worker, and how; enough to finish or take back a start that was cut off. */
export interface WorkerStarter {
  /** The starting process, and its start time when it could be read. */
  pid: number;
  startedAt?: string;
  /** Folder of the start gate. Without one a cut-off start cannot be judged. */
  gateDir?: string;
}

/** What the background runner made of the end of one of its workers (T16849). */
export interface RunnerEnd {
  /**
   * `done`: nothing follows. `held`: the task is not started again until somebody asks for it.
   * `retry`: it is, after `retryAt`.
   */
  outcome: 'done' | 'held' | 'retry';
  /** Why, for the status. */
  reason: string;
  /** Paid failures of the task up to this one. */
  attempts: number;
  /** Unix epoch ms; only for `retry`. */
  retryAt?: number;
  /** It ended without a result; several in a row pause the runner. */
  empty?: true;
  /** Somebody asked for another try, which also forgets the failures. */
  released?: true;
  /** US dollars by the harness's own estimate; `null` when it gave no figure (T16869). */
  usd?: number | null;
  /** From its start to its end. */
  durationMs?: number;
}

/** A persisted record of one spawned worker process. */
export interface WorkerRecord extends OrcaWorkerSettlement {
  /** `tasks_agent_instances.id` of the record. */
  recordId: string;
  /** Task the worker runs. */
  taskId: string;
  /** Adapter instance id returned by `adapter.spawn`. */
  instanceId: string;
  /** Agent id the SubagentStart hook was dispatched with (SubagentStop reuses it). */
  agentId: string;
  /** Spawn provider id (e.g. `claude-code`). */
  provider: string;
  /** Root process id of the worker, when the adapter reported one. */
  pid: number | null;
  /** Process-group id of the worker suite, when the adapter reported one. */
  pgid: number | null;
  /** Kernel start time of `pid`: with it a reused pid is not taken for the worker (T16853). */
  processStartedAt?: string;
  /** Where `pid` means something: the {@link processPlace} of who started the worker (T16853). */
  place?: string;
  /** The {@link processBoot} it was started under (T16855). */
  boot?: string;
  /** The background runner started it, and settles its end (T16849). */
  runner?: 'open' | 'settled';
  /** The setting of the runner it was started under (`enabledAt`); another one never finishes it. */
  runnerSwitch?: string;
  /** What followed from its end; stored in the same write that settles it. */
  runnerEnd?: RunnerEnd;
  /** How often its finished work could not be checked yet, and when it is tried again. */
  runnerCheck?: { count: number; nextAt: number };
  /** The process that started the worker, and the start gate it used, if any (T16855). */
  starter?: WorkerStarter;
  /** Which start of the task this is, from 1; absent on records from before T16853. */
  attempt?: number;
  /** Generation of the task claim this start holds; absent when it holds none or is older. */
  claimEpoch?: number;
  /** Working directory (worktree) the worker runs in. */
  worktree: string;
  /** AgentMBX mailbox of the spawning lead, when known. */
  leadMailbox: string | null;
  /** The worker's own AgentMBX mailbox, when its spawn named one (T16364). */
  mailbox?: string | null;
  /** `persistent` for a named role, else `ephemeral`; never read to decide a permission (T16374). */
  lifetime: AgentLifetime;
  /** The role name, or `worker` for a worker named after its task. */
  role: string;
  /** What became of that mailbox after the worker stopped. */
  mailboxEnd?: WorkerMailboxEnd;
  /** Whether the lead was told about the end. */
  leadNotice?: WorkerNotice;
  /** CLEO ended the worker's session after its stop; its claims are released (T16371). */
  sessionHandled?: true;
  /** CLEO session the worker was spawned under. */
  sessionId: string | null;
  /** ISO time the worker was spawned. */
  startedAt: string;
  /** ISO time of the worker's last recorded heartbeat. */
  lastHeartbeat?: string;
  /** ISO time of observed exit or atomic retirement of a resource-free Orca predecessor. */
  stoppedAt: string | null;
  /** Its task was closed while it ran: it has until then to store its report (T16366). */
  endDueAt?: string;
  /** Recorded exit status when a local worker closed via `markWorkerExited` or sweep. */
  exitStatus?: WorkerExitStatus;
  /** The worker's final result: stored before it exits, else derived at its observed end. */
  result?: WorkerResult;
  /** External execution custody; a nullable PID never settles this attempt. */
  execution?: OrcaAttempt;
  /** Canonical report settlement, independent of acceptance and resource release. */
  report?: OrcaWorkerReport;
}

/** Input for {@link recordWorker}: a {@link WorkerRecord} to store; no lifetime means ephemeral. */
export type NewWorkerRecord = Partial<Pick<WorkerRecord, 'lifetime' | 'role'>> &
  Omit<
    WorkerRecord,
    | 'lifetime'
    | 'role'
    | 'recordId'
    | 'startedAt'
    | 'lastHeartbeat'
    | 'stoppedAt'
    | 'report'
    | 'endDueAt'
    | 'exitStatus'
    | 'result'
    | 'mailboxEnd'
    | 'processStartedAt'
    | 'place'
    | 'boot'
    | 'starter'
    | 'runner'
    | 'runnerSwitch'
    | 'runnerEnd'
    | 'runnerCheck'
    | 'attempt'
    | 'claimEpoch'
    | keyof OrcaWorkerSettlement
  > & {
    /** Folder of the start gate the adapter will use. */
    gateDir?: string;
    /** The background runner starts it, under this setting. */
    byRunner?: string;
  };

/** Metadata keys stored in `agent_instances.metadata_json` for a worker. */
interface WorkerMetadata extends OrcaWorkerSettlement {
  kind: 'worker';
  instanceId: string;
  agentId: string;
  provider: string;
  pid: number | null;
  pgid: number | null;
  processStartedAt?: string;
  place?: string;
  boot?: string;
  starter?: WorkerStarter;
  runner?: 'open' | 'settled';
  runnerSwitch?: string;
  runnerEnd?: RunnerEnd;
  runnerCheck?: { count: number; nextAt: number };
  attempt?: number;
  worktree: string;
  leadMailbox?: string | null;
  mailbox?: string | null;
  /** The role of a persistent agent; absent for an ephemeral one. */
  persistentRole?: string;
  mailboxEnd?: WorkerMailboxEnd;
  leadNotice?: WorkerNotice;
  /** The worker's session was dealt with after its stop ({@link endWorkerSession}). */
  sessionHandled?: true;
  endDueAt?: string;
  exitStatus?: WorkerExitStatus;
  result?: WorkerResult;
  execution?: OrcaAttempt;
  /** Grant this exact dispatch may release. Absent on legacy records and leads. */
  dispatchClaimEpoch?: number;
  report?: OrcaWorkerReport;
}

/**
 * Typed refusal for a worker row whose ownership metadata cannot be read.
 * @remarks Unreadable custody never disappears from the census and never
 * authorizes another editor; every reader refuses with the same fix.
 */
function unreadableWorkerError(row: AgentInstanceRow, what: string): CleoError {
  // @sync-invariant none:local-only unreadable local worker custody refuses instead of authorizing another editor
  return new CleoError(
    ExitCode.SPAWN_VALIDATION_FAILED,
    `Worker ownership unavailable for ${row.id} (${row.taskId ?? 'unknown task'}): ${what}.`,
    {
      details: { field: 'recordId', recordId: row.id, taskId: row.taskId },
      fix: `Restore the store from a snapshot taken before ${row.id} was corrupted (cleo backup list, then cleo restore backup --id <backupId> --dry-run); reconcile its Orca Dispatch before spawning ${row.taskId ?? 'the task'} again.`,
    },
  );
}

/**
 * Whether an attempt is a first start CLEO never sent to Orca.
 * @remarks Such an attempt owns no Orca request, Task or Dispatch, so it never
 * holds custody, even when a legacy write left its row open.
 * @param execution - Stored attempt, if any.
 * @returns True only for a resource-free `not_launched` first attempt.
 */
function isUnlaunchedRefusal(execution: OrcaAttempt | undefined): boolean {
  return (
    execution?.startRefusal === 'not_launched' &&
    execution.state === 'failed' &&
    execution.resourceState === 'stopped' &&
    execution.startRequestId === null &&
    execution.dispatchId === null &&
    execution.orcaTaskId === null &&
    execution.retryOf === null &&
    execution.failureCount === 0
  );
}

/** Parse a worker row's metadata; null for any non-worker agent instance. */
function parseWorkerMetadata(row: AgentInstanceRow): WorkerMetadata | null {
  let meta: Partial<WorkerMetadata>;
  try {
    meta = JSON.parse(row.metadataJson ?? '{}') as Partial<WorkerMetadata>;
  } catch {
    return null;
  }
  if (
    meta === null ||
    typeof meta !== 'object' ||
    meta.kind !== 'worker' ||
    typeof meta.instanceId !== 'string'
  )
    return null;
  // Invalid external custody must fail a read, never disappear from the census.
  try {
    if (meta.execution !== undefined) meta.execution = orcaAttemptSchema.parse(meta.execution);
    if (meta.report !== undefined) meta.report = orcaWorkerReportSchema.parse(meta.report);
    Object.assign(meta, orcaWorkerSettlementSchema.parse(meta));
  } catch {
    // @sync-invariant none:local-only corrupt custody refuses every reader instead of authorizing another editor
    throw unreadableWorkerError(row, 'corrupt Orca execution metadata');
  }
  return meta as WorkerMetadata;
}

/** Silence after which an agent-registry row proves nothing about a running worker. */
const REGISTRY_SILENCE_MS = 24 * 60 * 60 * 1000;

/**
 * Whether an open row came from the agent registry (`registerAgent`), not from
 * {@link recordWorker}, and has been silent for a day. A worker record always
 * names its task, so a row with neither a task nor any worker field is none, and
 * belongs to no checkout. Unparseable metadata still counts as unreadable custody.
 */
function isSilentRegistryRow(row: AgentInstanceRow): boolean {
  if (row.taskId !== null) return false;
  if (!(Date.now() - Date.parse(row.lastHeartbeat) >= REGISTRY_SILENCE_MS)) return false;
  const text = row.metadataJson ?? '{}';
  if (!text.trimStart().startsWith('{')) return false;
  try {
    const keys = Object.keys(JSON.parse(text) as Partial<WorkerMetadata>);
    return !keys.some((key) => ['kind', 'instanceId', 'worktree', 'execution'].includes(key));
  } catch {
    return false;
  }
}

/** Project an agent instance row onto a {@link WorkerRecord}. */
function toWorkerRecord(row: AgentInstanceRow, meta: WorkerMetadata): WorkerRecord {
  return {
    recordId: row.id,
    taskId: row.taskId ?? '',
    instanceId: meta.instanceId,
    agentId: meta.agentId,
    provider: meta.provider,
    pid: meta.pid ?? null,
    pgid: meta.pgid ?? null,
    ...(meta.processStartedAt ? { processStartedAt: meta.processStartedAt } : {}),
    ...(meta.place ? { place: meta.place } : {}),
    ...(meta.boot ? { boot: meta.boot } : {}),
    ...(meta.starter ? { starter: meta.starter } : {}),
    ...(meta.runner ? { runner: meta.runner } : {}),
    ...(meta.runnerSwitch ? { runnerSwitch: meta.runnerSwitch } : {}),
    ...(meta.runnerEnd ? { runnerEnd: meta.runnerEnd } : {}),
    ...(meta.runnerCheck ? { runnerCheck: meta.runnerCheck } : {}),
    ...(meta.attempt !== undefined ? { attempt: meta.attempt } : {}),
    ...(meta.dispatchClaimEpoch !== undefined ? { claimEpoch: meta.dispatchClaimEpoch } : {}),
    worktree: meta.worktree,
    leadMailbox: meta.leadMailbox ?? null,
    ...(meta.mailbox ? { mailbox: meta.mailbox } : {}),
    lifetime: meta.persistentRole ? 'persistent' : 'ephemeral',
    role: meta.persistentRole ?? 'worker',
    ...(meta.mailboxEnd ? { mailboxEnd: meta.mailboxEnd } : {}),
    ...(meta.leadNotice ? { leadNotice: meta.leadNotice } : {}),
    ...(meta.sessionHandled ? { sessionHandled: true } : {}),
    sessionId: row.sessionId,
    startedAt: row.startedAt,
    lastHeartbeat: row.lastHeartbeat,
    stoppedAt: row.stoppedAt,
    ...(meta.endDueAt ? { endDueAt: meta.endDueAt } : {}),
    ...(meta.exitStatus !== undefined ? { exitStatus: meta.exitStatus } : {}),
    ...(meta.result ? { result: meta.result } : {}),
    ...(meta.execution ? { execution: meta.execution } : {}),
    ...(meta.report ? { report: meta.report } : {}),
    ...orcaWorkerSettlementSchema.parse(meta),
  };
}

/** Test-only pause point inside the retry reservation; `null` in production. */
let retryReservationProbe: (() => void) | null = null;

/**
 * Install a synchronous pause point that runs inside the retry reservation
 * transaction, after the predecessor check and immediately before the
 * `metadataJson` + `stoppedAt` CAS that retires the predecessor.
 *
 * @remarks Test seam only (T14494): a multi-process test parks two processes
 * here so both are about to run the CAS. Production code never installs one.
 * @param probe - Synchronous callback, or `null` to remove it.
 * @example
 * ```ts
 * setRetryReservationProbe(() => waitForBarrierSync());
 * ```
 */
export function setRetryReservationProbe(probe: (() => void) | null): void {
  retryReservationProbe = probe;
}

/**
 * Persist a record for a worker the adapter left running.
 *
 * @param worker - The worker to record.
 * @param cwd - Project root.
 * @param predecessor - Exact resource-free Orca attempt atomically replaced by its retry.
 * @returns The stored record.
 */
export async function recordWorker(
  worker: NewWorkerRecord,
  cwd?: string,
  predecessor?: WorkerRecord,
): Promise<WorkerRecord> {
  const place = processPlace();
  const boot = processBoot();
  const starterStartedAt = worker.execution ? null : await readWorkerStartTime(process.pid);
  const metadata: WorkerMetadata = {
    kind: 'worker',
    ...(place ? { place } : {}),
    ...(boot ? { boot } : {}),
    ...(worker.byRunner ? { runner: 'open' as const, runnerSwitch: worker.byRunner } : {}),
    ...(worker.execution
      ? {}
      : {
          starter: {
            pid: process.pid,
            ...(starterStartedAt ? { startedAt: starterStartedAt } : {}),
            ...(worker.gateDir ? { gateDir: worker.gateDir } : {}),
          },
        }),
    instanceId: worker.instanceId,
    agentId: worker.agentId,
    provider: worker.provider,
    pid: worker.pid,
    pgid: worker.pgid,
    worktree: worker.worktree,
    leadMailbox: worker.leadMailbox,
    ...(worker.mailbox ? { mailbox: worker.mailbox } : {}),
    ...(worker.lifetime === 'persistent' && worker.role ? { persistentRole: worker.role } : {}),
    ...(worker.execution ? { execution: orcaAttemptSchema.parse(worker.execution) } : {}),
  };
  if (
    metadata.execution &&
    (metadata.execution.launch.taskId !== worker.taskId ||
      metadata.execution.launch.instanceId !== worker.instanceId ||
      metadata.execution.launch.agentId !== worker.agentId ||
      metadata.execution.launch.workerSessionId !== worker.sessionId ||
      metadata.execution.launch.harness !== worker.provider ||
      metadata.execution.launch.worktreePath !== worker.worktree ||
      worker.pid !== null ||
      worker.pgid !== null)
  ) {
    // @sync-invariant none:local-only external resource custody cannot acquire native PID ownership or another worker identity
    throw new Error('Orca attempt does not match its worker record.');
  }
  if (predecessor) {
    const previous = predecessor.execution;
    const next = metadata.execution;
    if (
      !previous ||
      !next ||
      predecessor.taskId !== worker.taskId ||
      !previous.dispatchId ||
      !previous.runId ||
      !previous.orcaTaskId ||
      !['failed', 'stopped'].includes(previous.state) ||
      previous.resourceState !== 'stopped' ||
      previous.failureCount >= 3 ||
      next.failureCount !== previous.failureCount ||
      next.state !== 'launching' ||
      next.dispatchId !== null ||
      !next.startRequestKey ||
      next.startRequestKey === previous.startRequestKey ||
      next.startRequestKey === previous.startRequestId ||
      next.startRequestId !== null ||
      next.stopRequestKey !== undefined ||
      next.stopRequestId !== null ||
      next.retryOf !== previous.dispatchId ||
      next.runId !== previous.runId ||
      next.orcaTaskId !== previous.orcaTaskId ||
      next.launch.instanceId === previous.launch.instanceId ||
      next.promptDigest !== previous.promptDigest ||
      next.workspaceId !== previous.workspaceId ||
      next.workspaceSelector !== previous.workspaceSelector ||
      JSON.stringify(next.context) !== JSON.stringify(previous.context) ||
      JSON.stringify({ ...next.launch, instanceId: previous.launch.instanceId }) !==
        JSON.stringify(previous.launch) ||
      JSON.stringify(next.startBinding) !==
        JSON.stringify({
          runId: previous.runId,
          orcaTaskId: previous.orcaTaskId,
          retryOf: previous.dispatchId,
        })
    ) {
      // @sync-invariant none:local-only replacement custody requires a resource-free exact predecessor and the same Task retry chain
      throw new Error('Orca retry cannot replace unresolved custody or change its assignment.');
    }
  }
  const now = new Date().toISOString();
  const row: AgentInstanceRow = {
    id: generateAgentId(),
    agentType: 'executor',
    status: 'active',
    sessionId: worker.sessionId,
    taskId: worker.taskId,
    startedAt: now,
    lastHeartbeat: now,
    stoppedAt: null,
    errorCount: 0,
    totalTasksCompleted: 0,
    // A busy worker has no spare capacity.
    capacity: '0',
    metadataJson: JSON.stringify(metadata),
    parentAgentId: null,
  };
  const db = await getDb(cwd);
  let stored = row;
  // A native start takes the writer lock first, so of two racing starts one sees the other.
  const behaviors = worker.execution
    ? (['deferred', 'immediate'] as const)
    : (['immediate'] as const);
  for (const behavior of behaviors) {
    try {
      stored = reserveWorkerRow(db, worker, row, metadata, predecessor, now, behavior);
      break;
    } catch (err) {
      if (!predecessor || !isSqliteWriteConflict(err)) throw err;
      // An unrelated WAL commit can invalidate both readers. Recheck custody once under the writer lock.
      if (behavior === 'deferred') continue;
      // @sync-invariant none:local-only contention cannot authorize a launch without a committed reservation
      throw new Error('Orca retry reservation lost; no new launch is authorized.', { cause: err });
    }
  }
  if (cwd !== undefined)
    await pruneWorkerRecords(cwd).catch((err) => {
      // Old records may wait for the next start; this one must not fail for them.
      getLogger('engine:orchestrate').warn(
        { err: String(err) },
        'closed worker records not pruned',
      );
    });
  return toWorkerRecord(stored, parseWorkerMetadata(stored) ?? metadata);
}

/**
 * SQLITE_BUSY, the primary result code shared by its extended forms:
 * SQLITE_BUSY_SNAPSHOT (517, a read snapshot went stale before its first write),
 * SQLITE_BUSY_RECOVERY (261) and SQLITE_BUSY_TIMEOUT (773).
 */
const SQLITE_BUSY = 5;

/**
 * Whether an error, or any error in its `cause` chain, is a SQLite write
 * conflict: SQLITE_BUSY or one of its extended codes. Which one a losing
 * writer gets depends on timing: 517 when the winner already committed, 5 when
 * the winner still held the write lock as the loser tried to upgrade.
 * @param err - Thrown value; drizzle wraps the node:sqlite error in `cause`.
 * @returns `true` for the SQLITE_BUSY family only; every other error is `false`.
 */
function isSqliteWriteConflict(err: unknown): boolean {
  const seen = new Set<Error>();
  for (let current = err; current instanceof Error && !seen.has(current); ) {
    seen.add(current);
    if (
      'errcode' in current &&
      typeof current.errcode === 'number' &&
      (current.errcode & 0xff) === SQLITE_BUSY
    ) {
      return true;
    }
    current = current.cause;
  }
  return false;
}

/**
 * Insert one worker row in a single transaction, retiring the exact predecessor
 * first when this is a retry.
 * @remarks The immediate retry repeats every predecessor check before writing.
 * The external launch follows a committed reservation and is never retried here.
 */
function reserveWorkerRow(
  db: Awaited<ReturnType<typeof getDb>>,
  worker: NewWorkerRecord,
  row: AgentInstanceRow,
  metadata: WorkerMetadata,
  predecessor: WorkerRecord | undefined,
  now: string,
  behavior: 'deferred' | 'immediate',
): AgentInstanceRow {
  return db.transaction(
    (tx) => {
      const known = tx
        .select()
        .from(tasksAgentInstances)
        .where(eq(tasksAgentInstances.taskId, worker.taskId))
        .all();
      const open = known.filter((existing) => {
        const meta = parseWorkerMetadata(existing);
        if (meta && isUnlaunchedRefusal(meta.execution)) {
          // An unsent start left open by an interrupted legacy write owns nothing: close it here.
          if (existing.stoppedAt === null)
            tx.update(tasksAgentInstances)
              .set({ stoppedAt: now, status: 'stopped' })
              .where(
                and(
                  eq(tasksAgentInstances.id, existing.id),
                  eq(tasksAgentInstances.metadataJson, existing.metadataJson ?? '{}'),
                  isNull(tasksAgentInstances.stoppedAt),
                ),
              )
              .run();
          return false;
        }
        return (
          existing.stoppedAt === null ||
          (meta !== null && isCurrentOrcaWorker(toWorkerRecord(existing, meta)))
        );
      });
      if (predecessor) {
        const previous = open.find((existing) => existing.id === predecessor.recordId);
        if (
          open.length !== 1 ||
          !previous ||
          JSON.stringify(parseWorkerMetadata(previous)?.execution) !==
            JSON.stringify(predecessor.execution)
        ) {
          // @sync-invariant none:local-only a concurrent retry or observation invalidates this replacement reservation
          throw new Error(
            behavior === 'immediate'
              ? 'Orca retry reservation lost; no new launch is authorized.'
              : 'Orca predecessor changed; reload its exact worker record before retry.',
          );
        }
        if (behavior === 'deferred') retryReservationProbe?.();
        const retired = tx
          .update(tasksAgentInstances)
          .set({
            status: 'stopped',
            stoppedAt: previous.stoppedAt ?? now,
            metadataJson: JSON.stringify({ ...parseWorkerMetadata(previous), retiredAt: now }),
          })
          .where(
            and(
              eq(tasksAgentInstances.id, predecessor.recordId),
              eq(tasksAgentInstances.metadataJson, previous.metadataJson ?? '{}'),
              previous.stoppedAt === null
                ? isNull(tasksAgentInstances.stoppedAt)
                : eq(tasksAgentInstances.stoppedAt, previous.stoppedAt),
            ),
          )
          .run();
        if (Number(retired.changes) !== 1) {
          // @sync-invariant none:local-only only one successor may acquire this exact predecessor's custody
          throw new Error('Orca retry reservation lost; no new launch is authorized.');
        }
      } else if (
        open.some((existing) => worker.execution || parseWorkerMetadata(existing)?.execution)
      ) {
        // @sync-invariant none:local-only duplicate local execution custody cannot start another editor
        throw new Error(
          `Execution custody already exists for ${worker.taskId}; inspect its worker record before recovery.`,
        );
      }
      const metas = known.flatMap((existing) => parseWorkerMetadata(existing) ?? []);
      const holder = open.flatMap((existing) => {
        const meta = parseWorkerMetadata(existing);
        return meta && !meta.execution ? [toWorkerRecord(existing, meta)] : [];
      })[0];
      // @sync-invariant none:local-only one open worker per task on this device; nothing is written
      if (!worker.execution && holder) throw workerStillOpenError(holder, 'open');
      const counted = {
        ...metadata,
        attempt: Math.max(metas.length, ...metas.map((meta) => meta.attempt ?? 0)) + 1,
      };
      // Bind inside the reservation. A later grant can reuse both the session and agent.
      let insert: AgentInstanceRow = { ...row, metadataJson: JSON.stringify(counted) };
      if (
        (!metadata.execution || metadata.execution.launch.role === 'worker') &&
        worker.sessionId
      ) {
        const grant = tx
          .select({ epoch: tasksTasks.claimEpoch })
          .from(tasksTasks)
          .where(
            and(
              eq(tasksTasks.id, worker.taskId),
              eq(tasksTasks.claimedBySession, worker.sessionId),
              // A native record carries the hook's agent id, not the one that claimed.
              ...(metadata.execution ? [eq(tasksTasks.claimedByAgent, worker.agentId)] : []),
            ),
          )
          .get();
        if (grant && grant.epoch > 0) {
          insert = {
            ...row,
            metadataJson: JSON.stringify({ ...counted, dispatchClaimEpoch: grant.epoch }),
          };
        }
      }
      if (worker.byRunner && insert.metadataJson === JSON.stringify(counted)) {
        // @sync-invariant none:local-only a runner start without the task's claim is refused; nothing is written
        throw new CleoError(
          ExitCode.TASK_CLAIMED,
          `The claim of this start of ${worker.taskId} is gone.`,
          { fix: 'Nothing to do: the next turn of the runner looks at the task again.' },
        );
      }
      tx.insert(tasksAgentInstances).values(insert).run();
      return insert;
    },
    { behavior },
  );
}

/**
 * Advance only the open dispatch holding the immediately preceding live grant.
 * The caller holds the task claim transaction's write lock.
 */
export function advanceWorkerClaimEpoch(
  db: Awaited<ReturnType<typeof getDb>>,
  taskId: string,
  previous: TaskClaim,
  nextEpoch: number,
): void {
  const workers = db
    .select()
    .from(tasksAgentInstances)
    .where(
      and(
        eq(tasksAgentInstances.taskId, taskId),
        eq(tasksAgentInstances.sessionId, previous.sessionId),
        eq(tasksAgentInstances.agentType, 'executor'),
        isNull(tasksAgentInstances.stoppedAt),
      ),
    )
    .all();
  for (const row of workers) {
    const meta = parseWorkerMetadata(row);
    if (
      !meta ||
      meta.agentId !== previous.agentId ||
      meta.dispatchClaimEpoch !== nextEpoch - 1 ||
      meta.report ||
      meta.execution?.launch.role !== 'worker' ||
      !isCurrentOrcaWorker(toWorkerRecord(row, meta))
    )
      continue;
    // @sync-side-effect task.claim.stale-epoch the dispatch grant follows the claim in this transaction
    const advanced = db
      .update(tasksAgentInstances)
      .set({
        metadataJson: sql`json_set(${tasksAgentInstances.metadataJson}, '$.dispatchClaimEpoch', ${nextEpoch})`,
      })
      .where(
        and(
          eq(tasksAgentInstances.id, row.id),
          eq(tasksAgentInstances.metadataJson, row.metadataJson ?? '{}'),
        ),
      )
      .run();
    if (Number(advanced.changes) !== 1) {
      // @sync-invariant task.claim.stale-epoch a lost dispatch update rolls the acquisition back
      throw new Error(
        'Worker claim changed during acquisition. Reload the dispatch before retrying.',
      );
    }
    return;
  }
}

/**
 * Compare-and-set external custody on an existing worker row. Concurrent CLI
 * calls cannot both reserve a stop or replay, or overwrite a newer receipt.
 * @remarks Preserves assignment identity and monotonic circuit-breaker history.
 * @param record - Last read worker record and expected CAS revision.
 * @param execution - New observation or operation reservation for the same attempt.
 * @param cwd - Owning CLEO project root.
 * @returns The updated record with its next local CAS revision.
 * @example
 * ```ts
 * const reserved = await updateWorkerExecution(record, pendingStop, projectRoot);
 * ```
 */
export async function updateWorkerExecution(
  record: WorkerRecord,
  execution: OrcaAttempt,
  cwd: string,
): Promise<WorkerRecord> {
  const expected = record.execution;
  const next = orcaAttemptSchema.parse({ ...execution, revision: (expected?.revision ?? 0) + 1 });
  if (
    !expected ||
    JSON.stringify(expected.launch) !== JSON.stringify(next.launch) ||
    JSON.stringify(expected.context) !== JSON.stringify(next.context) ||
    expected.promptDigest !== next.promptDigest ||
    expected.workspaceId !== next.workspaceId ||
    expected.workspaceSelector !== next.workspaceSelector ||
    next.failureCount < expected.failureCount ||
    expected.retryOf !== next.retryOf ||
    (expected.startRefusal !== undefined && expected.startRefusal !== next.startRefusal) ||
    JSON.stringify(expected.startBinding) !== JSON.stringify(next.startBinding) ||
    expected.startRequestKey !== next.startRequestKey ||
    (expected.startRequestKey !== undefined &&
      next.startRequestId !== null &&
      next.startRequestId !== expected.startRequestKey) ||
    (expected.startRequestId !== null && next.startRequestId !== expected.startRequestId) ||
    (expected.stopRequestKey !== undefined && next.stopRequestKey !== expected.stopRequestKey) ||
    (expected.stopRequestId !== null && next.stopRequestId !== expected.stopRequestId) ||
    (expected.runId !== null && next.runId !== expected.runId) ||
    (expected.orcaTaskId !== null && next.orcaTaskId !== expected.orcaTaskId) ||
    (expected.dispatchId !== null && next.dispatchId !== expected.dispatchId)
  ) {
    // @sync-invariant none:local-only external attempt identity and breaker history are immutable
    throw new Error('Cannot replace the identity or breaker history of an Orca attempt.');
  }
  const db = await getDb(cwd);
  const row = db
    .select()
    .from(tasksAgentInstances)
    .where(eq(tasksAgentInstances.id, record.recordId))
    .get();
  const meta = row ? parseWorkerMetadata(row) : null;
  if (
    !row ||
    !meta ||
    !isCurrentOrcaWorker(toWorkerRecord(row, meta)) ||
    JSON.stringify(meta.execution) !== JSON.stringify(expected)
  ) {
    // @sync-invariant none:local-only stale external custody updates cannot overwrite a newer observation
    throw new Error('Worker execution changed; reload the exact record before recovery.');
  }
  // A start never sent to Orca is recorded and retired in this same write, so no
  // interruption can leave it holding custody.
  const retire = isUnlaunchedRefusal(next) && row.stoppedAt === null;
  const now = new Date().toISOString();
  const stoppedAt = retire ? now : row.stoppedAt;
  const lastHeartbeat = next.observedAt || now;
  const result = db
    .update(tasksAgentInstances)
    .set({
      metadataJson: JSON.stringify({ ...meta, execution: next }),
      lastHeartbeat,
      ...(retire ? { stoppedAt, status: 'stopped' } : {}),
    })
    .where(
      and(
        eq(tasksAgentInstances.id, record.recordId),
        eq(tasksAgentInstances.metadataJson, row.metadataJson ?? '{}'),
        row.stoppedAt === null
          ? isNull(tasksAgentInstances.stoppedAt)
          : eq(tasksAgentInstances.stoppedAt, row.stoppedAt),
      ),
    )
    .run();
  if (Number(result.changes) !== 1) {
    // @sync-invariant none:local-only only one caller may reserve an external execution mutation
    throw new Error('Worker execution reservation lost; no new operation is authorized.');
  }
  return toWorkerRecord({ ...row, stoppedAt, lastHeartbeat }, { ...meta, execution: next });
}

/**
 * Persist the first validated report and release its exact task grant, retaining resource custody.
 * @param record - Current worker and expected execution revision.
 * @param report - Original report bytes, transport identity and validated manifest link.
 * @param cwd - Owning project root.
 * @returns The stored record; identical duplicate reports retain the first receipt.
 * @throws When identity, content or a concurrent custody change conflicts.
 * @remarks The accessor's immediate transaction covers the report, outbox, release and audit.
 * No task acceptance or resource hook is emitted. A replay can only restore the outbox.
 * @example
 * ```ts
 * const settled = await recordWorkerReport(record, validatedReport, projectRoot);
 * ```
 */
export async function recordWorkerReport(
  record: WorkerRecord,
  report: OrcaWorkerReport,
  cwd: string,
): Promise<WorkerRecord> {
  const receipt = orcaWorkerReportSchema.parse(report);
  const execution = record.execution;
  if (
    !execution ||
    execution.launch.taskId !== record.taskId ||
    execution.launch.workerSessionId !== record.sessionId ||
    execution.launch.agentId !== record.agentId ||
    receipt.event.runtimeId !== execution.context.runtimeId ||
    receipt.event.runId !== execution.runId ||
    receipt.event.orcaTaskId !== execution.orcaTaskId ||
    receipt.event.dispatchId !== execution.dispatchId ||
    receipt.reportDigest !== createHash('sha256').update(receipt.reportText).digest('hex')
  ) {
    // @sync-invariant none:local-only a report cannot change its exact worker identity or original bytes
    throw new Error('Worker report identity or digest does not match its record.');
  }
  const accessor = await getTaskAccessor(cwd);
  const tx = await getDb(cwd);
  return accessor.transaction(async () => {
    const row = tx
      .select()
      .from(tasksAgentInstances)
      .where(eq(tasksAgentInstances.id, record.recordId))
      .get();
    const meta = row ? parseWorkerMetadata(row) : null;
    if (
      !row ||
      !meta ||
      !isCurrentOrcaWorker(toWorkerRecord(row, meta)) ||
      row.taskId !== record.taskId ||
      row.sessionId !== record.sessionId ||
      meta.agentId !== record.agentId ||
      JSON.stringify(meta.execution) !== JSON.stringify(execution)
    ) {
      // @sync-invariant none:local-only retired or concurrently changed custody cannot receive a stale report
      throw new Error('Worker execution changed; reload the exact record before report ingestion.');
    }
    if (meta.report) {
      if (
        meta.report.reportDigest !== receipt.reportDigest ||
        meta.report.manifestId !== receipt.manifestId ||
        meta.report.manifestDigest !== receipt.manifestDigest
      ) {
        // @sync-invariant none:local-only a second delivery cannot replace the settled logical report
        throw new Error('A different worker report is already settled for this Dispatch.');
      }
      if (meta.reportDelivery) return toWorkerRecord(row, meta);
    }
    if (!meta.report) {
      const task = tx.select().from(tasksTasks).where(eq(tasksTasks.id, record.taskId)).get();
      const claim = task ? claimFromColumns(task) : undefined;
      if (
        !claim ||
        !isLiveClaim(claim) ||
        claim.sessionId !== record.sessionId ||
        claim.agentId !== record.agentId ||
        (meta.dispatchClaimEpoch !== undefined && claim.epoch !== meta.dispatchClaimEpoch)
      ) {
        // @sync-invariant none:local-only report settlement must still own the exact claim at commit time
        throw new Error('Worker task claim changed before report settlement.');
      }
      if (
        receipt.event.outcome === 'succeeded' &&
        execution.launch.role === 'worker' &&
        meta.dispatchClaimEpoch !== undefined
      ) {
        // @sync-side-effect task.claim.stale-epoch release only this validated worker_done grant
        const released = await accessor.unclaimTask(record.taskId, {
          sessionId: claim.sessionId,
          expect: claim,
        });
        // @sync-invariant task.claim.stale-epoch a lost grant rolls back the report and outbox
        if (!released) throw new Error('Worker task claim changed before report settlement.');
        await accessor.appendLog({
          action: 'orca_worker_claim_released',
          taskId: record.taskId,
          actor: record.agentId,
          sessionId: claim.sessionId,
          details: {
            dispatchId: receipt.event.dispatchId,
            recordId: record.recordId,
            epoch: claim.epoch,
          },
        });
      }
    }
    const canonical = meta.report ?? receipt;
    const event = canonical.event;
    const metadata: WorkerMetadata = {
      ...meta,
      report: canonical,
      result: finalResult(
        { ...meta, report: canonical },
        undefined,
        undefined,
        canonical.ingestedAt,
      ),
      reportDelivery: {
        key: `cleo-orca-report:${createHash('sha256')
          .update(JSON.stringify([event.runtimeId, event.runId, event.dispatchId, event.messageId]))
          .digest('hex')}`,
        mailbox: meta.leadMailbox ?? null,
        state: 'pending',
        messageId: null,
        deliveredAt: null,
        lastError: null,
      },
    };
    const updated = tx
      .update(tasksAgentInstances)
      .set({ metadataJson: JSON.stringify(metadata) })
      .where(
        and(
          eq(tasksAgentInstances.id, record.recordId),
          eq(tasksAgentInstances.metadataJson, row.metadataJson ?? '{}'),
          row.stoppedAt === null
            ? isNull(tasksAgentInstances.stoppedAt)
            : eq(tasksAgentInstances.stoppedAt, row.stoppedAt),
        ),
      )
      .run();
    if (Number(updated.changes) !== 1) {
      // @sync-invariant none:local-only losing the report reservation rolls back the release
      throw new Error('Worker report settlement lost; reload the exact record.');
    }
    return toWorkerRecord(row, metadata);
  });
}

/**
 * Retire a confirmed `agent_unconfigured` refusal that created no Dispatch.
 * @remarks This releases no task, session or filesystem resource and emits no exit hook.
 * @param record - Exact persisted refusal, after recording its unusable route.
 * @param cwd - Owning project root.
 * @returns The archived pre-dispatch attempt, still readable for audit.
 */
export async function retireUnconfiguredOrcaWorker(
  record: WorkerRecord,
  cwd: string,
): Promise<WorkerRecord> {
  const execution = record.execution;
  if (
    execution?.startRefusal !== 'agent_unconfigured' ||
    execution.state !== 'failed' ||
    execution.resourceState !== 'stopped' ||
    execution.dispatchId !== null ||
    execution.orcaTaskId !== null ||
    execution.retryOf !== null ||
    execution.failureCount !== 0
  ) {
    // @sync-invariant none:local-only only a confirmed pre-dispatch route refusal can be retired without exit proof
    throw new Error('Cannot retire an unresolved or dispatched Orca attempt.');
  }
  const db = await getDb(cwd);
  const row = db
    .select()
    .from(tasksAgentInstances)
    .where(eq(tasksAgentInstances.id, record.recordId))
    .get();
  const meta = row ? parseWorkerMetadata(row) : null;
  if (!row || !meta || JSON.stringify(meta.execution) !== JSON.stringify(execution)) {
    // @sync-invariant none:local-only stale refusal receipts cannot retire newer custody
    throw new Error('Orca refusal changed; reload its exact record.');
  }
  const stoppedAt = new Date().toISOString();
  const result = db
    .update(tasksAgentInstances)
    .set({ stoppedAt, status: 'stopped' })
    .where(
      and(
        eq(tasksAgentInstances.id, record.recordId),
        eq(tasksAgentInstances.metadataJson, row.metadataJson ?? '{}'),
        isNull(tasksAgentInstances.stoppedAt),
      ),
    )
    .run();
  if (Number(result.changes) !== 1) {
    // @sync-invariant none:local-only one caller owns retirement of a confirmed refusal
    throw new Error('Orca refusal retirement lost; no replacement is authorized.');
  }
  return { ...record, stoppedAt };
}

/**
 * Find external custody that forbids another spawn, including uncertain attempts.
 * @remarks Unreadable ownership for the same task refuses dispatch.
 * @param taskId - CLEO task whose external custody must be checked.
 * @param cwd - Owning CLEO project root.
 * @returns The retained Orca worker, or null when none exists.
 * @example
 * ```ts
 * const retained = await findOrcaWorker('T14455', projectRoot);
 * ```
 */
export async function findOrcaWorker(taskId: string, cwd: string): Promise<WorkerRecord | null> {
  const db = await getDb(cwd);
  const rows = db
    .select()
    .from(tasksAgentInstances)
    .where(
      and(eq(tasksAgentInstances.taskId, taskId), eq(tasksAgentInstances.agentType, 'executor')),
    )
    .all();
  for (const row of rows) {
    const meta = parseWorkerMetadata(row);
    if (!meta && row.stoppedAt !== null) continue;
    if (!meta) {
      // @sync-invariant none:local-only unreadable custody for the same task cannot authorize another editor
      throw unreadableWorkerError(row, 'unreadable worker ownership metadata');
    }
    const record = toWorkerRecord(row, meta);
    if (isCurrentOrcaWorker(record)) return record;
  }
  return null;
}

/**
 * Whether an Orca assignment still owns its execution mapping, even after physical exit.
 * @param record - Worker record to inspect.
 * @returns False for explicit retirement, legacy retired predecessors and starts never sent to Orca.
 * @remarks Physical exit does not authorize a replacement Run or Task.
 * @example
 * ```ts
 * if (isCurrentOrcaWorker(record)) retainItsExactDispatch(record);
 * ```
 */
export function isCurrentOrcaWorker(record: WorkerRecord): boolean {
  return Boolean(
    record.execution &&
      !record.retiredAt &&
      !isUnlaunchedRefusal(record.execution) &&
      (record.stoppedAt === null || record.resourceRelease),
  );
}

/**
 * Record an AgentMBX send result without changing report, task or resource settlement.
 * @param recordId - Worker holding the durable outbox entry.
 * @param delivery - Result for its immutable logical key and lead mailbox.
 * @param cwd - Owning project root.
 * @returns The current worker; delivery acknowledgements never regress.
 * @remarks A lost acknowledgement is replayed through the same provider idempotency key.
 * An immediate transaction serializes acknowledgements before reading their shared outbox.
 * @example
 * ```ts
 * await recordWorkerReportDelivery(recordId, acknowledged, projectRoot);
 * ```
 */
export async function recordWorkerReportDelivery(
  recordId: string,
  delivery: OrcaReportDelivery,
  cwd: string,
): Promise<WorkerRecord> {
  const next = orcaReportDeliverySchema.parse(delivery);
  const db = await getDb(cwd);
  return db.transaction(
    (tx) => {
      const row = tx
        .select()
        .from(tasksAgentInstances)
        .where(eq(tasksAgentInstances.id, recordId))
        .get();
      const meta = row ? parseWorkerMetadata(row) : null;
      if (
        !row ||
        !meta?.report ||
        !meta.reportDelivery ||
        meta.reportDelivery.key !== next.key ||
        meta.reportDelivery.mailbox !== next.mailbox ||
        (next.state === 'delivered' && (!next.messageId || !next.deliveredAt))
      ) {
        // @sync-invariant none:local-only only the stored report's exact outbox entry may be acknowledged
        throw new Error('Worker report delivery does not match its durable outbox.');
      }
      if (meta.reportDelivery.state === 'delivered') return toWorkerRecord(row, meta);
      const metadata = { ...meta, reportDelivery: next };
      const updated = tx
        .update(tasksAgentInstances)
        .set({ metadataJson: JSON.stringify(metadata) })
        .where(
          and(
            eq(tasksAgentInstances.id, recordId),
            eq(tasksAgentInstances.metadataJson, row.metadataJson ?? '{}'),
          ),
        )
        .run();
      if (Number(updated.changes) !== 1) {
        // @sync-invariant none:local-only concurrent transport acknowledgements cannot replace newer settlement
        throw new Error('Worker report delivery changed; retry its stored logical key.');
      }
      return toWorkerRecord(row, metadata);
    },
    { behavior: 'immediate' },
  );
}

/**
 * Close physical Orca resources only after an exact provider observation proves release.
 * @param record - Worker after the adapter's verified worker-show observation.
 * @param cwd - Owning project root.
 * @returns Its physical exit receipt; concurrent observations emit one stop hook.
 * @remarks Keeps report, claim, checkout and retry-chain custody independent of exit.
 * @example
 * ```ts
 * const exited = await settleOrcaWorkerResource(observed, projectRoot);
 * ```
 */
export async function settleOrcaWorkerResource(
  record: WorkerRecord,
  cwd: string,
): Promise<WorkerRecord> {
  const execution = record.execution;
  if (record.resourceRelease || execution?.resourceState !== 'stopped') return record;
  const dispatchId = execution.dispatchId;
  const receipt = execution.lastReceipt;
  if (!dispatchId || !receipt || !isCurrentOrcaWorker(record)) {
    // @sync-invariant none:local-only only a current provider-proven exact resource exit can close a worker
    throw new Error('No exact Orca resource release proof is stored.');
  }
  const db = await getDb(cwd);
  const releasedAt = new Date().toISOString();
  const closed = db.transaction((tx) => {
    const row = tx
      .select()
      .from(tasksAgentInstances)
      .where(eq(tasksAgentInstances.id, record.recordId))
      .get();
    const meta = row ? parseWorkerMetadata(row) : null;
    if (
      !row ||
      !meta ||
      JSON.stringify(meta.execution) !== JSON.stringify(execution) ||
      !isCurrentOrcaWorker(toWorkerRecord(row, meta))
    ) {
      // @sync-invariant none:local-only stale release observations cannot close replacement custody
      throw new Error('Orca resource observation changed; reload the exact worker.');
    }
    if (meta.resourceRelease) return null;
    const metadata = {
      ...meta,
      result: finalResult(
        meta,
        undefined,
        tx
          .select({ status: tasksTasks.status })
          .from(tasksTasks)
          .where(eq(tasksTasks.id, row.taskId ?? ''))
          .get()?.status,
        releasedAt,
      ),
      resourceRelease: {
        dispatchId,
        releasedAt,
        receiptDigest: createHash('sha256').update(receipt).digest('hex'),
        receipt,
      },
    };
    const updated = tx
      .update(tasksAgentInstances)
      .set({ status: 'stopped', stoppedAt: releasedAt, metadataJson: JSON.stringify(metadata) })
      .where(
        and(
          eq(tasksAgentInstances.id, row.id),
          eq(tasksAgentInstances.metadataJson, row.metadataJson ?? '{}'),
          isNull(tasksAgentInstances.stoppedAt),
        ),
      )
      .run();
    if (Number(updated.changes) !== 1) return null;
    return toWorkerRecord({ ...row, stoppedAt: releasedAt }, metadata);
  });
  if (!closed)
    return (
      (await listWorkerRecords(cwd, true)).find((worker) => worker.recordId === record.recordId) ??
      record
    );
  await dispatchWorkerStop(closed, releasedAt, undefined, cwd);
  return closed;
}

/**
 * List every persisted worker record, newest first.
 *
 * @param cwd - Project root.
 * @param strict - True refuses incomplete ownership before cleanup. A passive
 *   reader may instead collect unreadable record IDs on a read-only snapshot.
 * @param concerns - With strict true: whether an unreadable row that names a
 *   task could own what the caller cleans up. False skips the row; a row that
 *   names no task is always refused.
 * @returns All worker records, open and stopped.
 */
export async function listWorkerRecords(
  cwd?: string,
  strict: boolean | ((recordId: string) => void) = false,
  concerns?: (row: Pick<AgentInstanceRow, 'taskId' | 'metadataJson'>) => boolean,
): Promise<WorkerRecord[]> {
  const rows =
    typeof strict === 'function'
      ? await readExecutorSnapshot(cwd)
      : (await getDb(cwd))
          .select()
          .from(tasksAgentInstances)
          .where(eq(tasksAgentInstances.agentType, 'executor'))
          .all();
  return workerRecordsFromRows(rows, strict, concerns);
}

/** Apply the same custody and metadata checks to a full census or one session's workers. */
export function workerRecordsFromRows(
  rows: AgentInstanceRow[],
  strict: boolean | ((recordId: string) => void),
  concerns?: (row: Pick<AgentInstanceRow, 'taskId' | 'metadataJson'>) => boolean,
): WorkerRecord[] {
  const records: WorkerRecord[] = [];
  for (const row of rows) {
    let meta: WorkerMetadata | null;
    try {
      meta = parseWorkerMetadata(row);
    } catch (error) {
      // Only a passive census can skip a corrupt row. Cleanup and custody reads
      // must still refuse the entire operation, including for stopped records.
      if (strict === true && row.taskId && concerns?.(row) === false) continue;
      if (typeof strict !== 'function') throw error;
      strict(row.id);
      continue;
    }
    if (
      strict &&
      row.stoppedAt === null &&
      (meta
        ? typeof meta.worktree !== 'string' || !isAbsolute(meta.worktree)
        : !isSilentRegistryRow(row))
    ) {
      if (typeof strict === 'function') {
        strict(row.id);
        continue;
      }
      if (row.taskId && concerns?.(row) === false) continue;
      // @sync-invariant none:local-only unreadable local worker ownership forbids worktree cleanup
      throw unreadableWorkerError(row, 'unreadable metadata or a non-absolute worktree path');
    }
    if (meta) records.push(toWorkerRecord(row, meta));
  }
  return records.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

/**
 * The final result of a worker whose end is observed: what it reported, else what its task says.
 *
 * @param meta - The record's stored metadata.
 * @param explicitStatus - Status the caller names; it never overrides a report.
 * @param taskStatus - Status of the worker's task.
 * @param at - ISO time of the end.
 */
function finalResult(
  meta: WorkerMetadata,
  explicitStatus: WorkerExitStatus | undefined,
  taskStatus: TaskStatus | undefined,
  at: string,
): WorkerResult {
  if (meta.result?.source === 'report') return meta.result;
  // Only a complete, manifest-backed Orca report is ever ingested.
  if (meta.report)
    return {
      status: 'complete',
      source: 'report',
      recordedAt: meta.report.ingestedAt,
      manifestId: meta.report.manifestId,
    };
  if (meta.result) return meta.result;
  return {
    status: explicitStatus ?? exitStatusForTask(taskStatus),
    source: 'derived',
    recordedAt: at,
  };
}

/**
 * Take the writer lock before checking for an open record. Only the winner
 * reads task status and stores the exit and the final result alongside the
 * stop in one update. A worker that still runs (`workerGone` false: it is
 * closed only because nothing can watch it) gets no derived result.
 */
async function claimWorkerStop(
  recordId: string,
  explicitStatus: WorkerExitStatus | undefined,
  cwd: string,
  workerGone: boolean,
): Promise<WorkerRecord | null> {
  const db = await getDb(cwd);
  return db.transaction(
    (tx) => {
      const open = and(eq(tasksAgentInstances.id, recordId), isNull(tasksAgentInstances.stoppedAt));
      const row = tx.select().from(tasksAgentInstances).where(open).get();
      const meta = row && parseWorkerMetadata(row);
      if (!row || !meta || meta.execution) return null;

      const stoppedAt = new Date().toISOString();
      const result = finalResult(
        meta,
        explicitStatus,
        tx
          .select({ status: tasksTasks.status })
          .from(tasksTasks)
          .where(eq(tasksTasks.id, row.taskId ?? ''))
          .get()?.status,
        stoppedAt,
      );
      const metadata = {
        ...meta,
        exitStatus: result.status,
        ...(workerGone || result.source === 'report' ? { result } : {}),
      };
      const updated = tx
        .update(tasksAgentInstances)
        .set({ status: 'stopped', stoppedAt, metadataJson: JSON.stringify(metadata) })
        .where(and(open, eq(tasksAgentInstances.metadataJson, row.metadataJson ?? '{}')))
        .run();
      return Number(updated.changes) === 1 ? toWorkerRecord({ ...row, stoppedAt }, metadata) : null;
    },
    { behavior: 'immediate' },
  );
}

/**
 * Update a record with what the adapter reported once spawn returned: the
 * instance id it actually used and the worker's pid/pgid.
 */
async function updateWorkerSpawn(
  record: WorkerRecord,
  spawned: Pick<WorkerRecord, 'instanceId' | 'pid' | 'pgid' | 'processStartedAt'>,
  cwd: string,
): Promise<WorkerRecord> {
  const db = await getDb(cwd);
  db.transaction(
    (tx) => {
      // A fast exit hook may have already recorded the final metadata.
      const open = and(
        eq(tasksAgentInstances.id, record.recordId),
        isNull(tasksAgentInstances.stoppedAt),
      );
      const row = tx.select().from(tasksAgentInstances).where(open).get();
      const meta = row && parseWorkerMetadata(row);
      if (!meta) return;
      // A fast worker may have stored its result already; keep it.
      const metadataJson = JSON.stringify({ ...meta, ...spawned, starter: undefined });
      tx.update(tasksAgentInstances).set({ metadataJson }).where(open).run();
    },
    { behavior: 'immediate' },
  );
  return { ...record, ...spawned };
}

/**
 * Store the process of a start while it waits at the gate (T16855). Only then may the gate open:
 * from here on a cut-off start can be finished from the record.
 *
 * @param recordId - The record written before the spawn.
 * @param pid - The waiting process.
 * @param cwd - Project root.
 * @throws When the record is not open any more, or its claim is over or was taken over since; the
 *   caller must end the process.
 */
export async function saveWorkerProcess(recordId: string, pid: number, cwd: string): Promise<void> {
  const processStartedAt = await readWorkerStartTime(pid);
  const db = await getDb(cwd);
  // One statement decides: a claim taken over a moment ago leaves no process behind the gate.
  // A record without a generation is an older or unclaimed start by hand, never one of the runner.
  const claimed = sql`((json_extract(${tasksAgentInstances.metadataJson}, '$.dispatchClaimEpoch') IS NULL
    AND json_extract(${tasksAgentInstances.metadataJson}, '$.runner') IS NULL) OR EXISTS (
    SELECT 1 FROM ${tasksTasks} WHERE ${tasksTasks.id} = ${tasksAgentInstances.taskId}
      AND ${tasksTasks.claimedBySession} = ${tasksAgentInstances.sessionId}
      AND ${tasksTasks.claimEpoch} > 0
      AND ${tasksTasks.claimEpoch} = json_extract(${tasksAgentInstances.metadataJson}, '$.dispatchClaimEpoch')
      AND ${tasksTasks.leaseExpiresAt} > ${claimClockNow()}))`;
  const saved = db
    .update(tasksAgentInstances)
    .set({
      metadataJson: sql`json_set(${tasksAgentInstances.metadataJson}, '$.pid', ${pid}, '$.processStartedAt', ${processStartedAt})`,
    })
    .where(
      and(eq(tasksAgentInstances.id, recordId), isNull(tasksAgentInstances.stoppedAt), claimed),
    )
    .run();
  if (Number(saved.changes) !== 1) {
    // @sync-invariant none:local-only a start that lost its record or claim must not run a worker
    throw new Error('The record of this start was closed, or its claim is over.');
  }
}

/**
 * Set when a running worker is ended although it stored no report, or take that time back.
 *
 * @param recordId - The worker record.
 * @param dueAt - ISO time, or `null` to let the worker run on.
 * @param cwd - Project root.
 * @returns `false` when a time is already set, or the record is closed; nothing is written then.
 * @task T16366
 */
export async function saveWorkerEndDue(
  recordId: string,
  dueAt: string | null,
  cwd: string,
): Promise<boolean> {
  const db = await getDb(cwd);
  return db.transaction(
    (tx) => {
      const open = and(eq(tasksAgentInstances.id, recordId), isNull(tasksAgentInstances.stoppedAt));
      const row = tx.select().from(tasksAgentInstances).where(open).get();
      const meta = row && parseWorkerMetadata(row);
      if (!meta || (dueAt !== null && meta.endDueAt)) return false;
      const metadataJson = JSON.stringify({ ...meta, endDueAt: dueAt ?? undefined });
      tx.update(tasksAgentInstances).set({ metadataJson }).where(open).run();
      return true;
    },
    { behavior: 'immediate' },
  );
}

/** Line of a worker's start text that names the command. Only a worker with a record gets it. */
export const WORKER_RESULT_LINE =
  '**Store your result:** as your very last step, when you will do no more work, run `cleo orchestrate worker-exit --report "<Return Format Contract block>"` once, also when partial or blocked. The first report is final: nothing you do after it is recorded. CLEO passes it to your lead, so do not mail that report as well.';

/** What {@link saveWorkerResult} did. */
export type SaveWorkerResultOutcome =
  /** `stored` is false when the same report was already there. */
  | { kind: 'saved'; record: WorkerRecord; stored: boolean }
  /** A complete report whose manifest entry does not cover the worker's task. */
  | { kind: 'unbacked'; taskId: string }
  /** Another report is final; it stays. */
  | { kind: 'conflict'; record: WorkerRecord }
  /** The session has no worker record. */
  | { kind: 'unknown' };

/**
 * Store a worker's own report as its final result (T16367): on its open record, or on the last one
 * when the record closed before the report came. It replaces a derived result, never a report.
 *
 * @param sessionId - The worker's own CLEO session.
 * @param result - The checked report.
 * @param cwd - Project root.
 * @param backedTasks - Tasks the report's manifest entry covers; `null` when it needs none.
 * @returns What was stored.
 * @task T16367
 */
export async function saveWorkerResult(
  sessionId: string,
  result: WorkerResult & { source: 'report' },
  cwd: string,
  backedTasks: readonly string[] | null,
): Promise<SaveWorkerResultOutcome> {
  const db = await getDb(cwd);
  return db.transaction(
    (tx): SaveWorkerResultOutcome => {
      const own = tx
        .select()
        .from(tasksAgentInstances)
        .where(eq(tasksAgentInstances.sessionId, sessionId))
        .orderBy(desc(tasksAgentInstances.startedAt))
        .all()
        .flatMap((row) => {
          const meta = parseWorkerMetadata(row);
          return meta && !meta.retiredAt ? [{ row, meta }] : [];
        });
      const mine = own.find(({ row }) => row.stoppedAt === null) ?? own[0];
      if (!mine) return { kind: 'unknown' };
      const { row, meta } = mine;
      if (backedTasks && !backedTasks.includes(row.taskId ?? ''))
        return { kind: 'unbacked', taskId: row.taskId ?? '' };
      if (meta.result?.source === 'report') {
        const same =
          meta.result.status === result.status &&
          meta.result.manifestId === result.manifestId &&
          JSON.stringify(meta.result.report) === JSON.stringify(result.report);
        const record = toWorkerRecord(row, meta);
        return same ? { kind: 'saved', record, stored: false } : { kind: 'conflict', record };
      }
      const metadata: WorkerMetadata = {
        ...meta,
        result,
        ...(meta.exitStatus === undefined ? {} : { exitStatus: result.status }),
      };
      tx.update(tasksAgentInstances)
        .set({ metadataJson: JSON.stringify(metadata) })
        .where(eq(tasksAgentInstances.id, row.id))
        .run();
      return { kind: 'saved', record: toWorkerRecord(row, metadata), stored: true };
    },
    { behavior: 'immediate' },
  );
}

/** What {@link settleWorkerAtSpawn} needs from the adapter's spawn result. */
export interface SpawnedWorker {
  /** Instance id the adapter returned. */
  instanceId: string;
  /** Whether the adapter left the worker running (`running` or `pending`). */
  running: boolean;
  /** Containment handle of the worker, when the adapter reported one. */
  ownership?: AgentSuiteOwnership;
  /** SubagentStop status to report when the record is closed at spawn. */
  stopStatus: WorkerExitStatus;
}

/**
 * Settle a pre-spawn record once the adapter returns.
 *
 * The record stays open only when its exit can be observed: the adapter
 * adopted the pre-assigned instance id (so it installed the worker-exit
 * hook) or reported a pid for the sweep. Otherwise (a spawn that already
 * ended, or a running worker with neither) the record is closed now and
 * SubagentStop fires at spawn, as before T14359: fail closed rather than a
 * record that never closes.
 *
 * @param record - The record written before spawn.
 * @param spawned - What the adapter reported.
 * @param cwd - Project root.
 * @returns True when the worker is tracked (its stop comes later).
 */
export async function settleWorkerAtSpawn(
  record: WorkerRecord,
  spawned: SpawnedWorker,
  cwd: string,
): Promise<boolean> {
  if (record.execution) return true;
  const pid = spawned.ownership?.pid ?? null;
  const hasExitHook = spawned.instanceId === record.instanceId;
  const processStartedAt = pid === null ? null : await readWorkerStartTime(pid);
  const updated = await updateWorkerSpawn(
    record,
    {
      instanceId: spawned.instanceId,
      pid,
      pgid: spawned.ownership?.pgid ?? null,
      ...(processStartedAt ? { processStartedAt } : {}),
    },
    cwd,
  );
  if (spawned.running && (hasExitHook || pid !== null)) return true;
  // A still-running worker closed only for lack of tracking keeps its session. A failed spawn
  // ends its own session, after it gave the task claim back (T12502).
  const ran = spawned.stopStatus !== 'failed';
  const closed = await closeWorker(updated, spawned.stopStatus, cwd, !spawned.running, ran);
  if (closed && !spawned.running) await skipWorkerNotice(closed, cwd);
  return false;
}

/**
 * Close a pre-spawn record whose spawn threw: the worker never ran. Its session is left to
 * the spawn, which first gives the task claim back (T12502).
 *
 * @param record - The record written before spawn.
 * @param cwd - Project root.
 */
export async function abandonWorkerRecord(record: WorkerRecord, cwd: string): Promise<void> {
  if (record.execution) return;
  const closed = await closeWorker(record, 'failed', cwd, true, false);
  if (closed) await skipWorkerNotice(closed, cwd);
}

/** The caller of the start already has the answer; a message would only repeat it. */
async function skipWorkerNotice(record: WorkerRecord, cwd: string): Promise<void> {
  const skipped = { state: 'skipped', checks: 0, checkedAt: new Date().toISOString() } as const;
  await saveWorkerEndStep(record.recordId, 'leadNotice', record.leadNotice, skipped, cwd);
}

/** SubagentStop completion status a worker exit reports. */
export type WorkerExitStatus = 'complete' | 'partial' | 'blocked' | 'failed';

/** Accepted values of {@link WorkerExitStatus}, for input validation. */
export const WORKER_EXIT_STATUSES: readonly WorkerExitStatus[] = [
  'complete',
  'partial',
  'blocked',
  'failed',
];

function exitStatusForTask(status: TaskStatus | undefined): WorkerExitStatus {
  if (status === 'done') return 'complete';
  if (status === 'blocked' || status === 'cancelled') return 'blocked';
  return 'partial';
}

/**
 * The stop status a worker's task implies. A process exit is not task
 * completion: an auth error, max turns or a crash also ends the session, so
 * only a task the worker finished reports `complete`; a still-active task
 * reports `partial`.
 *
 * @param taskId - The worker's task.
 * @param cwd - Project root.
 * @returns The derived status (`partial` when the task cannot be read).
 */
export async function deriveWorkerExitStatus(
  taskId: string,
  cwd: string,
): Promise<WorkerExitStatus> {
  try {
    const task = await (await getTaskAccessor(cwd)).loadSingleTask(taskId);
    return exitStatusForTask(task?.status);
  } catch {
    return 'partial';
  }
}

/**
 * Close an open record and dispatch its SubagentStop. Only the caller whose
 * compare-and-set closes the record dispatches, so the hook path and the pid
 * sweep can race and SubagentStop still fires once.
 *
 * When the worker is gone (`workerGone`), the winner then retires its own
 * spawned session (orphaned, its worktree locks released): a worker that
 * exits without `session end` would otherwise pin its worktree forever
 * (T14690). Orca records never reach here; their custody outlives physical
 * exit ({@link settleOrcaWorkerResource}).
 *
 * @param workerGone - True when the worker process has exited or never ran.
 * @param retireSession - False when the spawn ends the session of a gone worker itself.
 * @returns The closed record, or null when another caller closed it first.
 */
async function closeWorker(
  record: WorkerRecord,
  explicitStatus: WorkerExitStatus | undefined,
  cwd: string,
  workerGone: boolean,
  retireSession = true,
): Promise<WorkerRecord | null> {
  const closed = await claimWorkerStop(record.recordId, explicitStatus, cwd, workerGone);
  if (!closed?.stoppedAt) return null;
  await dispatchWorkerStop(closed, closed.stoppedAt, closed.exitStatus, cwd);
  if (workerGone) {
    await endWorkerSession(closed, cwd, retireSession);
    await settleWorkerMailbox(closed, cwd);
  }
  return closed;
}

/**
 * End the session of a worker that is gone, which releases the claims that session holds and no
 * other, then note it on the record: a session somebody resumes later is never ended again.
 * Without `retire` it is only noted: a failed spawn ends its session itself, or keeps a reused one.
 */
async function endWorkerSession(record: WorkerRecord, cwd: string, retire = true): Promise<void> {
  if (retire) {
    const { retireSpawnedWorkerSession } = await import('../sessions/retire-worker-session.js');
    await retireSpawnedWorkerSession(cwd, record.sessionId);
  }
  const db = await getDb(cwd);
  db.update(tasksAgentInstances)
    .set({
      metadataJson: sql`json_set(${tasksAgentInstances.metadataJson}, '$.sessionHandled', json('true'))`,
    })
    .where(eq(tasksAgentInstances.id, record.recordId))
    .run();
}

/**
 * Finish what a crash between a worker's stop and {@link endWorkerSession} left open (T16371).
 * Once the claim's lease is over there is nothing left to release. A session that serves another
 * open worker, or was used after the stop, is left alone.
 */
async function finishWorkerSession(
  record: WorkerRecord,
  records: readonly WorkerRecord[],
  cwd: string,
  isAlive: (pid: number) => boolean,
): Promise<void> {
  const { sessionId, stoppedAt, pid } = record;
  if (!sessionId || !stoppedAt || record.execution || record.sessionHandled) return;
  if (Date.now() > Date.parse(stoppedAt) + taskClaimLeaseMs()) return;
  // Without a pid only a derived result proves that the worker is gone.
  if (
    pid === null
      ? record.result?.source !== 'derived'
      : (await assessWorkerProcess(record, cwd, isAlive)) !== 'gone'
  )
    return;
  if (records.some((other) => other.stoppedAt === null && other.sessionId === sessionId)) return;
  const { getSession } = await import('../store/session-store.js');
  const lastActivity = (await getSession(sessionId, cwd))?.lastActivity;
  if (lastActivity && Date.parse(lastActivity) > Date.parse(stoppedAt)) return;
  await endWorkerSession(record, cwd);
}

/**
 * Checks after which an open mailbox end or notice is left as it is. The wait doubles from two minutes, so
 * the last one runs half an hour later: AgentMBX frees an idle conversation after ten minutes.
 */
const WORKER_END_CHECKS = 5;

/** Whether the wait after the last check is not over yet. */
function isWorkerEndCheckEarly(last: { checks: number; checkedAt: string } | undefined): boolean {
  return last !== undefined && Date.now() < Date.parse(last.checkedAt) + 2 ** last.checks * 60_000;
}

/**
 * Whether a stopped worker's mailbox still needs work: it is not settled, or its lead was not told
 * about the mail in it. An Orca worker counts once its resources are released and no retry took
 * over its mailbox.
 *
 * @param record - The worker.
 * @returns `true` when another check may settle it.
 * @task T16364
 */
export function isWorkerMailboxOpen(record: WorkerRecord): boolean {
  const end = record.mailboxEnd;
  if (!record.mailbox || record.stoppedAt === null || record.retiredAt) return false;
  if (record.execution && !record.resourceRelease) return false;
  if (!end) return true;
  if (end.checks >= WORKER_END_CHECKS) return false;
  const settled = end.state === 'released' || end.state === 'free';
  return !settled || Boolean(end.unread && !end.noticeId && record.leadMailbox);
}

/**
 * Whether the lead still has to be told that this worker ended. A worker closed only because
 * nothing can watch it counts once it reported. A report Orca relays has its own delivery.
 *
 * @param record - The worker.
 * @returns `true` when a message is due or may be repeated.
 * @task T16372
 */
export function isWorkerNoticeOpen(record: WorkerRecord): boolean {
  if (!record.leadMailbox || !record.result || record.stoppedAt === null) return false;
  if (record.retiredAt || record.report) return false;
  const notice = record.leadNotice;
  return !notice || (notice.state === 'unconfirmed' && notice.checks < WORKER_END_CHECKS);
}

/**
 * The mailboxes a task's follow-up worker may take over (T16374): an ended worker of that task gave
 * it back, and no running one has it.
 *
 * @param records - Every record of the project.
 * @param taskId - The task.
 * @returns The mailbox names.
 * @task T16374
 */
export function endedWorkerMailboxes(
  records: readonly WorkerRecord[],
  taskId: string,
): Set<string> {
  const mine = records.filter((r) => r.taskId === taskId && r.lifetime === 'ephemeral');
  const open = new Set(
    records.filter((r) => r.stoppedAt === null || isCurrentOrcaWorker(r)).map((r) => r.mailbox),
  );
  return new Set(
    mine.flatMap(({ mailbox, mailboxEnd }) =>
      mailbox && !open.has(mailbox) && isMailboxFree(mailboxEnd) ? [mailbox] : [],
    ),
  );
}

/**
 * Whether a worker belongs in the current lists (T16374): it runs, CLEO is still handling its end,
 * or it is the last run of a persistent role. Any other one is found by its task.
 *
 * @param record - The worker.
 * @param all - Every record of the project.
 * @returns `true` when the worker is listed without asking for its task.
 * @task T16374
 */
export function isListedWorker(record: WorkerRecord, all: readonly WorkerRecord[]): boolean {
  if (record.stoppedAt === null || isCurrentOrcaWorker(record)) return true;
  if (isWorkerNoticeOpen(record) || isWorkerMailboxOpen(record)) return true;
  return (
    record.lifetime === 'persistent' &&
    !all.some(
      (other) =>
        other.lifetime === 'persistent' &&
        other.role === record.role &&
        other.startedAt > record.startedAt,
    )
  );
}

/**
 * Store a step of what follows a worker's stop when nobody else stored one since.
 *
 * @param recordId - The worker record.
 * @param key - Which part: its mailbox or the message to its lead.
 * @param expected - The part as last read.
 * @param next - The part to store.
 * @param cwd - Project root.
 * @returns `false` when the stored part is no longer `expected`; nothing is written then.
 * @task T16364
 */
export async function saveWorkerEndStep<K extends 'mailboxEnd' | 'leadNotice'>(
  recordId: string,
  key: K,
  expected: WorkerRecord[K],
  next: NonNullable<WorkerRecord[K]>,
  cwd: string,
): Promise<boolean> {
  const db = await getDb(cwd);
  return db.transaction(
    (tx) => {
      const mine = eq(tasksAgentInstances.id, recordId);
      const row = tx.select().from(tasksAgentInstances).where(mine).get();
      const meta = row && parseWorkerMetadata(row);
      if (!meta || JSON.stringify(meta[key]) !== JSON.stringify(expected)) return false;
      const metadataJson = JSON.stringify({ ...meta, [key]: next });
      tx.update(tasksAgentInstances).set({ metadataJson }).where(mine).run();
      return true;
    },
    { behavior: 'immediate' },
  );
}

function isMailboxFree(end: WorkerMailboxEnd | undefined): boolean {
  return end?.state === 'free' || end?.state === 'released';
}

/**
 * Tell Nexus at once that an ephemeral worker is gone (T16374). Nexus knows no such status, so the
 * row goes `away` and expires after the shortest time it takes. Best effort.
 */
async function reportWorkerGone(record: WorkerRecord): Promise<void> {
  if (record.lifetime !== 'ephemeral' || !record.mailbox) return;
  const nexus = await import('../cloud/nexus-host-presence.js');
  if (!nexus.hostPresenceEnrolled()) return;
  const { harnessOfMbxCli } = await import('./agentmbx.js');
  await nexus.registerWorkerPresence(
    {
      name: record.mailbox,
      harness: harnessOfMbxCli(record.provider),
      status: 'away',
      lifetime: record.lifetime,
      role: record.role,
      task: record.taskId,
    },
    { ttlSeconds: nexus.HOST_PRESENCE_MIN_TTL_SECONDS },
  );
}

/**
 * Settle the mailbox of a stopped worker (T16364). Never throws: mail must not fail an exit or a
 * status read, and the next check continues where this one stopped.
 *
 * @param record - The stopped worker.
 * @param cwd - Project root.
 * @task T16364
 */
export async function settleWorkerMailbox(record: WorkerRecord, cwd: string): Promise<void> {
  if (!isWorkerMailboxOpen(record)) return;
  if (isWorkerEndCheckEarly(record.mailboxEnd)) return;
  try {
    const { endWorkerMailbox } = await import('./worker-mailbox.js');
    const end = await endWorkerMailbox(record, cwd);
    if (isMailboxFree(end) && !isMailboxFree(record.mailboxEnd)) await reportWorkerGone(record);
  } catch (err) {
    getLogger('engine:orchestrate').warn(
      { taskId: record.taskId, mailbox: record.mailbox, err: String(err) },
      'mailbox of a finished worker not settled',
    );
  }
}

/**
 * Tell the lead that a stopped worker ended (T16372). Never throws, for the same reason as
 * {@link settleWorkerMailbox}.
 */
async function settleWorkerNotice(record: WorkerRecord, cwd: string): Promise<void> {
  if (!isWorkerNoticeOpen(record) || isWorkerEndCheckEarly(record.leadNotice)) return;
  try {
    const { sendWorkerNotice } = await import('./worker-notice.js');
    await sendWorkerNotice(record, cwd);
  } catch (err) {
    getLogger('engine:orchestrate').warn(
      { taskId: record.taskId, lead: record.leadMailbox, err: String(err) },
      'lead not told about the end of a worker',
    );
  }
}

/** Send the existing lifecycle hook after the relevant durable exit CAS wins. */
async function dispatchWorkerStop(
  record: WorkerRecord,
  stoppedAt: string,
  explicitStatus: WorkerExitStatus | undefined,
  cwd: string,
): Promise<void> {
  const status = explicitStatus ?? (await deriveWorkerExitStatus(record.taskId, cwd));
  await hooks
    .dispatch('SubagentStop', cwd, {
      timestamp: stoppedAt,
      taskId: record.taskId,
      agentId: record.agentId,
      status,
      metadata: {
        instanceId: record.instanceId,
        pid: record.pid,
        ...(record.execution
          ? {
              backend: 'orca',
              dispatchId: record.execution.dispatchId,
              runtimeId: record.execution.context.runtimeId,
            }
          : {}),
      },
    })
    .catch((err) => {
      getLogger('engine:orchestrate').warn(
        { taskId: record.taskId, err: String(err) },
        'SubagentStop hook failed for an exited worker',
      );
    });
}

/** Which worker a {@link markWorkerExited} call names. */
export interface WorkerExitTarget {
  /** Adapter instance id of the worker (preferred). */
  instanceId?: string;
  /** The worker's own CLEO session; used when no instance id is given. */
  sessionId?: string;
}

/** Result of {@link markWorkerExited}. */
export interface WorkerExitResult {
  /** The matched record, or null when none matched. */
  record: WorkerRecord | null;
  /** True when this call closed the record and dispatched SubagentStop. */
  emitted: boolean;
}

/**
 * The worker's own completion signal: close its record and fire SubagentStop.
 *
 * This is the primary completion path. A worker runs it as its session ends
 * (the claude-code adapter installs it as the worker's `SessionEnd` hook:
 * `cleo orchestrate worker-exit --instance <id>`). Idempotent: a repeat call,
 * or a pid sweep that got there first, emits nothing.
 *
 * @param target - The worker to close, by instance id or session id.
 * @param status - Completion status for the SubagentStop payload; when
 *   omitted it is derived from the task ({@link deriveWorkerExitStatus}).
 * @param cwd - Project root.
 * @returns The matched record and whether this call emitted SubagentStop.
 */
export async function markWorkerExited(
  target: WorkerExitTarget,
  status: WorkerExitStatus | undefined,
  cwd: string,
): Promise<WorkerExitResult> {
  const records = await listWorkerRecords(cwd);
  const record =
    (target.instanceId !== undefined
      ? records.find((r) => r.instanceId === target.instanceId)
      : records.find((r) => r.stoppedAt === null && r.sessionId === target.sessionId)) ?? null;
  if (record === null || record.stoppedAt !== null || record.execution)
    return { record, emitted: false };
  const closed = await closeWorker(record, status, cwd, true);
  if (closed) await settleWorkerNotice(closed, cwd);
  return closed ? { record: closed, emitted: true } : { record, emitted: false };
}

/** How many closed worker records a project keeps, and for how long (T14400). */
export const WORKER_RECORD_LIMITS = {
  /** Older closed records go. */
  maxAgeDays: 30,
  /** Of the younger ones, only the newest this many stay, once they are a day old. */
  keep: 500,
  /** Most records one call removes. */
  batch: 200,
} as const;

/**
 * Whether a closed record still holds something nobody else has, whatever its age.
 *
 * @param taskClosed - Whether its task is done, cancelled or gone.
 */
function isWorkerRecordNeeded(record: WorkerRecord, taskClosed: boolean): boolean {
  if (record.stoppedAt === null) return true;
  // The background runner has not looked at its end, and its cost, yet.
  if (record.runner === 'open') return true;
  // It alone keeps its open task from being started, and paid for, again.
  if (record.runnerEnd && record.runnerEnd.outcome !== 'done' && !record.runnerEnd.released)
    if (!taskClosed) return true;
  // Unread mail, or a mailbox whose mail was never counted.
  if (record.mailbox && record.mailboxEnd?.unread !== 0) return true;
  // An open task may still retry an Orca worker from its record.
  if (record.execution && !taskClosed) return true;
  if (record.reportDelivery && record.reportDelivery.state !== 'delivered') return true;
  // Its digest proves that the report file in the checkout is stored, so the checkout may go.
  return Boolean(record.report) && existsSync(record.worktree);
}

/**
 * Remove closed worker records nobody needs any more (T14400): those past the age limit, and those
 * beyond the count limit whose result has reached the lead. Bounded, so a large backlog goes over
 * several calls. Every new worker record runs it.
 *
 * @param cwd - Project root.
 * @param limits - Overrides of {@link WORKER_RECORD_LIMITS}.
 * @returns The ids of the removed records.
 * @example
 * ```ts
 * const removed = await pruneWorkerRecords(projectRoot);
 * ```
 * @task T14400
 */
export async function pruneWorkerRecords(
  cwd: string,
  limits: { maxAgeDays?: number; keep?: number; batch?: number } = {},
): Promise<string[]> {
  const { maxAgeDays, keep, batch } = { ...WORKER_RECORD_LIMITS, ...limits };
  const day = 24 * 60 * 60 * 1000;
  const db = await getDb(cwd);
  return db.transaction(
    (tx) => {
      const closed = tx
        .select({ row: tasksAgentInstances, status: tasksTasks.status })
        .from(tasksAgentInstances)
        .leftJoin(tasksTasks, eq(tasksTasks.id, tasksAgentInstances.taskId))
        .where(
          and(
            eq(tasksAgentInstances.agentType, 'executor'),
            isNotNull(tasksAgentInstances.stoppedAt),
          ),
        )
        .orderBy(desc(tasksAgentInstances.stoppedAt))
        .all();
      const removable: string[] = [];
      let kept = 0;
      for (const { row, status } of closed) {
        let record: WorkerRecord;
        try {
          const meta = parseWorkerMetadata(row);
          if (!meta) continue;
          record = toWorkerRecord(row, meta);
        } catch {
          // An unreadable record is evidence for a repair, never garbage.
          continue;
        }
        const age = Date.now() - Date.parse(row.stoppedAt ?? '');
        const arrived = record.result && record.leadNotice?.state !== 'unconfirmed';
        const old = age > maxAgeDays * day || (kept >= keep && age > day && arrived);
        const taskClosed = status === null || ['done', 'cancelled', 'archived'].includes(status);
        if (old && !isWorkerRecordNeeded(record, taskClosed)) removable.push(row.id);
        else kept += 1;
      }
      // Oldest first, so a backlog shrinks from its end.
      const removed = removable.slice(-batch);
      if (removed.length > 0)
        tx.delete(tasksAgentInstances).where(inArray(tasksAgentInstances.id, removed)).run();
      return removed;
    },
    { behavior: 'immediate' },
  );
}

/**
 * True while a process with this pid exists (EPERM means it exists but
 * belongs to another user).
 *
 * shortcut: a pid the OS reused after the worker exited reads as alive, so
 * the stop is delayed until that process exits too; upgrade to comparing the
 * process start time when that shows up in practice.
 */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * The start time of a process. Without the native reader macOS answers through `ps`, whose value is
 * fixed there; Linux computes it from the clock, so only `/proc` counts.
 */
async function readWorkerStartTime(pid: number): Promise<string | null> {
  // Loaded here: a plain cleo orchestrate status looks at no start time.
  const { readProcessStartTimeForBroker } = await import('../identity/peer-credentials.js');
  const exact = await readProcessStartTimeForBroker(pid);
  if (exact !== null || process.platform !== 'darwin') return exact;
  const { readProcessStartTime } = await import('@cleocode/worktree');
  return readProcessStartTime(pid);
}

/** Whether a start time came from the exact reader; one from `ps` cannot be compared with it. */
function isExactStartTime(value: string): boolean {
  return /^[\d.]+$/.test(value);
}

/** What is known of one process of this place, by its number and start time. */
async function assessProcess(
  pid: number,
  startedAt: string | undefined,
  isAlive: (pid: number) => boolean,
): Promise<'running' | 'gone' | 'unproved'> {
  if (!isAlive(pid)) return 'gone';
  const current = startedAt ? await readWorkerStartTime(pid) : null;
  if (!startedAt || current === null || isExactStartTime(current) !== isExactStartTime(startedAt))
    return 'unproved';
  return current === startedAt ? 'running' : 'gone';
}

/**
 * Whether a cut-off start may go on: for every record, or as the caller decides for each. Such a
 * caller opens the gate itself with `open`, and answers whether it did, so that its decision and
 * the opening can be one step for others.
 */
export type FinishStarts = boolean | ((record: WorkerRecord, open: () => void) => Promise<boolean>);

/** How long a process at the start gate may take to follow a signal. */
const GATE_SIGNAL_MS = 10_000;

/** Poll until `done`, at most {@link GATE_SIGNAL_MS}. */
async function gateFollows(done: () => boolean): Promise<void> {
  for (const end = Date.now() + GATE_SIGNAL_MS; !done() && Date.now() < end; )
    await new Promise((resolve) => setTimeout(resolve, 20));
}

/**
 * Finish or take back a start whose starting process died before the start was settled (T16855).
 * Without a process on the record the gate never opened, so the harness did not run and never will.
 * With one, the same process gets the start signal again while the claim of this start lives, and
 * only when the caller may start something; otherwise it is ended.
 *
 * @returns What the worker is now.
 */
async function recoverStart(
  record: WorkerRecord,
  gateDir: string,
  cwd: string,
  isAlive: (pid: number) => boolean,
  finishStarts: FinishStarts,
): Promise<'running' | 'starting' | 'gone' | 'never-ran' | 'unproved'> {
  const { readStartGate, signalStartGate } = await import('./start-gate.js');
  const { pid } = record;
  if (pid === null) {
    signalStartGate(gateDir, 'abort');
    return 'never-ran';
  }
  const state = await assessProcess(pid, record.processStartedAt, isAlive);
  if (state !== 'running') return state;
  if (readStartGate(gateDir) === 'waiting') {
    const claim = (await (await getTaskAccessor(cwd)).loadSingleTask(record.taskId))?.claim;
    const own =
      claim !== undefined &&
      claim.sessionId === record.sessionId &&
      record.claimEpoch !== undefined &&
      (claim.epoch ?? 0) === record.claimEpoch &&
      // A start whose lease ran out is outdated: nobody waits for it any more.
      isLiveClaim(claim);
    if (own) {
      const open = () => signalStartGate(gateDir, 'release');
      if (typeof finishStarts === 'function') {
        if (!(await finishStarts(record, open))) return 'starting';
      } else if (finishStarts) open();
      else return 'starting';
    } else {
      signalStartGate(gateDir, 'abort');
      await gateFollows(() => !isAlive(pid));
      return isAlive(pid) ? 'unproved' : 'never-ran';
    }
  }
  await gateFollows(() => readStartGate(gateDir) === 'passed');
  if (readStartGate(gateDir) !== 'passed') return 'unproved';
  releaseScratch(gateDir);
  // A group under the worker's own number is the one it leads.
  const pgid = record.pgid ?? (probePidLiveness(-pid) === 'gone' ? null : pid);
  await updateWorkerSpawn(record, { instanceId: record.instanceId, pid, pgid }, cwd);
  return 'running';
}

/** Whether anything shows the worker at work after this computer's last start. */
async function seenAfterBoot(record: WorkerRecord, cwd: string): Promise<boolean> {
  const { getSession } = await import('../store/session-store.js');
  const session = record.sessionId ? await getSession(record.sessionId, cwd) : null;
  const bootedAt = Date.now() - uptime() * 1000;
  return [record.startedAt, record.lastHeartbeat, session?.lastActivity].some(
    (at) => Date.parse(at ?? '') > bootedAt,
  );
}

/**
 * What is known of a worker's process; a start that was cut off is finished or taken back first.
 *
 * `gone` needs proof, in the place the process was recorded: no such process and nothing left in
 * its group, another start time under its number, or a restart of the computer since. Cloned
 * machines can share a place, so a worker seen after this computer's start is not `gone` by a
 * restart. `starting`: the starting process is still at it. `never-ran`: the start was taken back.
 * Everything else is `unproved`, as is a record of another computer or container.
 *
 * @param record - The open record.
 * @param cwd - Project root.
 * @param isAlive - Liveness probe (injectable for tests).
 * @param finishStarts - Let a cut-off start go on. Only for a caller that starts workers itself; a
 *   reading command starts nothing and gets `starting`.
 * @returns The state.
 * @task T16853
 * @task T16855
 */
export async function assessWorkerProcess(
  record: WorkerRecord,
  cwd: string,
  isAlive: (pid: number) => boolean = isProcessAlive,
  finishStarts: FinishStarts = false,
): Promise<'running' | 'starting' | 'gone' | 'never-ran' | 'unproved'> {
  const { pid, pgid, place, boot, starter } = record;
  if (!place || place !== processPlace()) return 'unproved';
  const currentBoot = processBoot();
  if (boot && currentBoot && boot !== currentBoot)
    return (await seenAfterBoot(record, cwd)) ? 'unproved' : 'gone';
  if (starter) {
    const state = await assessProcess(starter.pid, starter.startedAt, isAlive);
    if (state !== 'gone') return state === 'running' ? 'starting' : state;
    if (starter.gateDir) return recoverStart(record, starter.gateDir, cwd, isAlive, finishStarts);
  }
  if (pid === null) return 'unproved';
  const state = await assessProcess(pid, record.processStartedAt, isAlive);
  return state === 'gone' && !isAlive(pid) && pgid && pgid > 1 && probePidLiveness(-pgid) !== 'gone'
    ? 'unproved'
    : state;
}

/** How long the exit command of a worker may itself still touch its session after the stop. */
const OWN_EXIT_MS = 5_000;

/** What a refused start says of the worker record in its way, and how the block ends. */
const START_REFUSALS = {
  running: {
    said: 'still runs',
    fix: () =>
      'Wait for its end, or send it the work (cleo orchestrate status lists it). Its record closes by itself when the process ends.',
  },
  unproved: {
    said: 'has an open record, and CLEO cannot prove whether it still runs',
    fix: (close: string) =>
      `Check that this worker does not run any more, also on another computer or in a container, then close its record with ${close}, which also frees its claim, and start again.`,
  },
  starting: {
    said: 'is being started right now',
    fix: () => 'Wait for that start, then read cleo orchestrate status.',
  },
  // Found by the store itself, which looks at no process.
  open: {
    said: 'got its record a moment ago; whether it runs was not checked',
    fix: () => 'Start again: the next start checks that worker first.',
  },
  resumed: {
    said: 'has ended, but its session was used again after that',
    fix: (_close: string, session: string) =>
      `Somebody may work on in that session. If nobody does, end it with ${session}, then start again.`,
  },
} as const;

/** The refusal of a start while an earlier worker of the task may still work. */
function workerStillOpenError(record: WorkerRecord, state: keyof typeof START_REFUSALS): CleoError {
  const { taskId, instanceId, pid, sessionId } = record;
  const who = `worker ${instanceId} (${pid === null ? 'no process number recorded' : `process ${pid}`}, started ${record.startedAt})`;
  const refusal = START_REFUSALS[state];
  // @sync-invariant none:local-only refuses before any write; a worker process belongs to this device
  return new CleoError(
    ExitCode.TASK_CLAIMED,
    `Refusing to start ${taskId}: ${who} ${refusal.said}.`,
    {
      fix: refusal.fix(
        `cleo orchestrate worker-exit --instance ${instanceId}`,
        `cleo session end --session ${sessionId}`,
      ),
      details: {
        field: 'taskId',
        taskId,
        recordId: record.recordId,
        instanceId,
        pid,
        sessionId,
        state,
      },
    },
  );
}

/**
 * Settle the end of a worker of the background runner: what follows from it and the mark that it
 * is settled are one write, so that an end is never lost and never counted twice (T16849).
 *
 * @param recordId - The worker record.
 * @param end - What follows.
 * @param cwd - Project root.
 * @returns `false` when it was settled before.
 */
export async function settleRunnerWorker(
  recordId: string,
  end: RunnerEnd,
  cwd: string,
): Promise<boolean> {
  const settled = (await getDb(cwd))
    .update(tasksAgentInstances)
    .set({
      metadataJson: sql`json_set(${tasksAgentInstances.metadataJson}, '$.runner', 'settled', '$.runnerEnd', json(${JSON.stringify(end)}))`,
    })
    .where(
      and(
        eq(tasksAgentInstances.id, recordId),
        sql`json_extract(${tasksAgentInstances.metadataJson}, '$.runner') = 'open'`,
      ),
    )
    .run();
  return Number(settled.changes) === 1;
}

/**
 * Note that the finished work of a worker of the background runner could not be checked yet.
 *
 * @param recordId - The worker record; its end stays unsettled.
 * @param check - How often so far, and when it is tried again.
 * @param cwd - Project root.
 */
export async function saveRunnerCheck(
  recordId: string,
  check: { count: number; nextAt: number },
  cwd: string,
): Promise<void> {
  (await getDb(cwd))
    .update(tasksAgentInstances)
    .set({
      metadataJson: sql`json_set(${tasksAgentInstances.metadataJson}, '$.runnerCheck', json(${JSON.stringify(check)}))`,
    })
    .where(eq(tasksAgentInstances.id, recordId))
    .run();
}

/**
 * Let the background runner start a task again that it holds or would try later.
 *
 * @param taskId - The task.
 * @param cwd - Project root.
 * @returns `false` when no settled end kept it.
 */
export async function releaseRunnerTask(taskId: string, cwd: string): Promise<boolean> {
  const meta = tasksAgentInstances.metadataJson;
  const released = (await getDb(cwd))
    .update(tasksAgentInstances)
    .set({ metadataJson: sql`json_set(${meta}, '$.runnerEnd.released', json('true'))` })
    .where(
      and(
        eq(tasksAgentInstances.taskId, taskId),
        sql`json_extract(${meta}, '$.runnerEnd.outcome') IN ('held', 'retry')`,
        sql`json_extract(${meta}, '$.runnerEnd.released') IS NULL`,
      ),
    )
    .run();
  return Number(released.changes) > 0;
}

/** A task's native worker records. A damaged record of another task does not matter here. */
async function nativeWorkersOf(taskId: string, cwd: string): Promise<WorkerRecord[]> {
  const rows = (await getDb(cwd))
    .select()
    .from(tasksAgentInstances)
    .where(
      and(eq(tasksAgentInstances.taskId, taskId), eq(tasksAgentInstances.agentType, 'executor')),
    )
    .all();
  return workerRecordsFromRows(rows, false).filter((record) => !record.execution);
}

/**
 * Wait while a worker of the task runs, for a caller whose next step works on the same task, as a
 * playbook's does. It returns at the end of that worker, or when its end cannot be observed; the
 * start that follows then decides.
 *
 * @param taskId - The task.
 * @param cwd - Project root.
 * @param options - Called once with the worker it waits for; pause between two looks; longest wait.
 * @returns `false` when the limit was over first.
 * @example
 * ```ts
 * await waitForTaskWorker('T1', projectRoot);
 * ```
 * @task T16853
 */
export async function waitForTaskWorker(
  taskId: string,
  cwd: string,
  {
    onWait,
    pollMs = 2_000,
    limitMs = WORKER_WAIT_LIMIT_MS,
  }: { onWait?: (worker: WorkerRecord) => void; pollMs?: number; limitMs?: number } = {},
): Promise<boolean> {
  let told = false;
  for (const end = Date.now() + limitMs; Date.now() < end; ) {
    let busy: WorkerRecord | undefined;
    for (const record of await nativeWorkersOf(taskId, cwd)) {
      if (record.stoppedAt !== null) continue;
      const state = await assessWorkerProcess(record, cwd, isProcessAlive, true);
      if (state === 'running' || state === 'starting') busy = record;
    }
    if (!busy) return true;
    if (!told) onWait?.(busy);
    told = true;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  return false;
}

/** The longest wait of {@link waitForTaskWorker}. */
const WORKER_WAIT_LIMIT_MS = 2 * 60 * 60_000;

/**
 * Close the record of a worker that is gone, and tell its lead.
 *
 * @returns The closed record, or null when another caller closed it first.
 */
async function closeGoneWorker(
  record: WorkerRecord,
  state: 'gone' | 'never-ran',
  cwd: string,
): Promise<WorkerRecord | null> {
  const closed = await closeWorker(record, state === 'gone' ? undefined : 'failed', cwd, true);
  if (closed) await settleWorkerNotice(closed, cwd);
  return closed;
}

/**
 * End the session of an ended attempt, which frees its claim, so that the next attempt gets its
 * own. The task's own handle proves that a start made the session.
 *
 * @returns `false` when the session was used again after the attempt: somebody may work in it.
 */
async function endAttemptSession(record: WorkerRecord, cwd: string): Promise<boolean> {
  const { taskId, sessionId, stoppedAt } = record;
  if (!sessionId || !stoppedAt) return true;
  const { endSession, getSession } = await import('../store/session-store.js');
  const session = await getSession(sessionId, cwd);
  if (session?.status !== 'active' || session.agentHandle !== `agent-${taskId.toLowerCase()}`)
    return true;
  const claim = (await (await getTaskAccessor(cwd)).loadSingleTask(taskId))?.claim;
  const stopped = Date.parse(stoppedAt);
  const claimedAgain =
    claim?.sessionId === sessionId &&
    (claim.epoch ?? 0) > (record.claimEpoch ?? claim.epoch ?? 0) &&
    Date.parse(claim.claimedAt) > stopped;
  if (claimedAgain || Date.parse(session.lastActivity ?? '') > stopped + OWN_EXIT_MS) return false;
  await endSession(sessionId, 'its worker has ended; the next start gets a new session', cwd);
  return true;
}

/**
 * Settle a task's earlier workers before another one starts, whoever starts it: a record whose
 * process is proved gone is closed, which frees its claim; any other open one refuses the start.
 * Then the session of an ended attempt is ended, so that every attempt gets its own. One that was
 * used again after the attempt's end may have somebody at work in it, so it refuses the start too.
 *
 * Orca custody has rules of its own ({@link findOrcaWorker}) and is not touched.
 *
 * @param taskId - The task to start.
 * @param cwd - Project root.
 * @throws CleoError `E_TASK_CLAIMED` naming the open worker and how the block ends.
 * @example
 * ```ts
 * await settleTaskWorkers('T1', projectRoot);
 * ```
 * @task T16853
 */
export async function settleTaskWorkers(taskId: string, cwd: string): Promise<void> {
  for (const record of await nativeWorkersOf(taskId, cwd)) {
    if (record.stoppedAt !== null) continue;
    const state = await assessWorkerProcess(record, cwd, isProcessAlive, true);
    if (state !== 'gone' && state !== 'never-ran') {
      // @sync-invariant none:local-only a worker process belongs to this device; nothing is written
      throw workerStillOpenError(record, state);
    }
    await closeGoneWorker(record, state, cwd);
  }
  for (const record of await nativeWorkersOf(taskId, cwd)) {
    // A start whose caller got the failure never used its session.
    if (record.exitStatus === 'failed' && record.leadNotice?.state === 'skipped') continue;
    // @sync-invariant none:local-only a session in use on this device; nothing is written
    if (!(await endAttemptSession(record, cwd))) throw workerStillOpenError(record, 'resumed');
  }
}

/**
 * Fallback for workers that died without running their exit hook: emit
 * SubagentStop once for every open record whose pid is gone.
 *
 * A record with no pid waits for its exit hook ({@link settleWorkerAtSpawn}
 * closes at spawn any record that has neither). The status is derived from
 * the task ({@link deriveWorkerExitStatus}): a crashed worker whose task is
 * still active reports `partial`. A stopped worker whose session, mailbox
 * or notice is not settled yet is checked again here ({@link finishWorkerSession},
 * {@link settleWorkerMailbox}, {@link settleWorkerNotice}).
 *
 * @param cwd - Project root.
 * @param isAlive - Liveness probe (injectable for tests).
 * @param finishStarts - As for {@link assessWorkerProcess}; `cleo orchestrate status` leaves it off.
 * @returns The records this call closed.
 */
export async function reconcileWorkerExits(
  cwd: string,
  isAlive: (pid: number) => boolean = isProcessAlive,
  finishStarts: FinishStarts = false,
): Promise<WorkerRecord[]> {
  const closed: WorkerRecord[] = [];
  const records = await listWorkerRecords(cwd);
  if (records.some((r) => r.endDueAt && r.stoppedAt === null && r.pid && isAlive(r.pid))) {
    const { endDueWorkers } = await import('./worker-finish.js');
    await endDueWorkers(cwd).catch((err) => {
      getLogger('engine:orchestrate').warn({ err: String(err) }, 'due worker end failed');
    });
  }
  for (const record of records) {
    await finishWorkerSession(record, records, cwd, isAlive);
    await settleWorkerMailbox(record, cwd);
    await settleWorkerNotice(record, cwd);
    if (record.execution || record.stoppedAt !== null) continue;
    const state = await assessWorkerProcess(record, cwd, isAlive, finishStarts);
    if (state !== 'gone' && state !== 'never-ran') continue;
    const done = await closeGoneWorker(record, state, cwd);
    if (!done) continue;
    await endAttemptSession(done, cwd);
    closed.push(done);
  }
  return closed;
}
