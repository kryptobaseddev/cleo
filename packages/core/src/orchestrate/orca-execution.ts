/**
 * Durable policy for prepared Orca assignments; no lifecycle settlement at launch.
 * @packageDocumentation
 */
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import {
  type OrcaAttempt,
  type OrcaContext,
  type OrcaExecutionAdapter,
  type OrcaLaunch,
  type OrcaWorkerRequest,
  orcaLaunchSchema,
  orcaWorkerDoneSchema,
  orcaWorkerRequestSchema,
} from '@cleocode/contracts/orca-execution.js';
import {
  computeProjectHash,
  readDeclaredProjectIdentity,
  resolveTaskWorktreePath,
} from '@cleocode/paths';
import { readWorktreeTaskLock } from '@cleocode/worktree';
import { type EngineResult, EngineResultError, engineError } from '../engine-result.js';
import { CleoError } from '../errors.js';
import { readContainedFile } from '../memory/manifest-identity.js';
import { readManifestEntries } from '../memory/pipeline-manifest-sqlite.js';
import { resolveSpawnReturnContract } from '../orchestration/spawn-prompt.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { isLiveClaim } from '../store/task-claim.js';
import { parseReturnMessage } from '../validation/protocol-common.js';
import {
  type AgentMbxClient,
  createAgentMbxClient,
  createProjectAgentMbxClient,
  isMbxTimeoutWarning,
  MBX_NAME,
  type SendRetryOptions,
  sendWithRetry,
} from './agentmbx.js';
import {
  isCurrentOrcaWorker,
  listWorkerRecords,
  newWorkerInstanceId,
  recordWorker,
  recordWorkerReport,
  recordWorkerReportDelivery,
  settleOrcaWorkerResource,
  settleWorkerMailbox,
  updateWorkerExecution,
  type WorkerRecord,
} from './worker-records.js';
import { checkWorkerReport } from './worker-report.js';

/**
 * Launch a payload already prepared once by CLEO's canonical spawn path. The
 * worker claim and worktree lock remain held on every uncertain outcome.
 * Routing consumes this primitive; final report settlement remains separate.
 * @remarks Consumes canonical preparation once; never provisions another checkout.
 * @param input - Prepared task, prompt, session and worktree lock receipt.
 * @param context - Verified local Orca runtime and original coordinator.
 * @param backend - Process adapter, injectable for offline fixtures.
 * @param runId - Previously persisted Run for this exact coordinator, if known.
 * @returns The durable attempt after recording its start receipt.
 * @throws CleoError when the first start failed before worker-start was sent;
 * that attempt is retired, so it never fences a later spawn of the task.
 * @example
 * ```ts
 * const record = await launchOrcaWorker(prepared, context, backend);
 * ```
 */
export async function launchOrcaWorker(
  input: OrcaLaunch,
  context: OrcaContext,
  backend: OrcaExecutionAdapter,
  runId: string | null = null,
): Promise<WorkerRecord> {
  const launch = orcaLaunchSchema.parse(input);
  await validatePreparedAssignment(launch);
  const workspace = await backend.preflight(launch, context);
  await validatePreparedAssignment(launch);
  const execution: OrcaAttempt = {
    backend: 'orca',
    version: 1,
    revision: 0,
    context,
    launch,
    promptDigest: createHash('sha256').update(launch.prompt).digest('hex'),
    ...workspace,
    state: 'launching',
    runId,
    orcaTaskId: null,
    dispatchId: null,
    retryOf: null,
    startBinding: { runId, orcaTaskId: null, retryOf: null },
    startRequestKey: randomUUID(),
    startRequestId: null,
    stopRequestId: null,
    failureCount: 0,
    resourceState: 'unknown',
    lastReceipt: null,
    lastError: null,
    observedAt: new Date().toISOString(),
  };
  const record = await recordWorker(
    {
      taskId: launch.taskId,
      instanceId: launch.instanceId,
      agentId: launch.agentId,
      provider: launch.harness,
      pid: null,
      pgid: null,
      worktree: launch.worktreePath,
      leadMailbox: launch.leadMailbox,
      mailbox: launch.mailbox,
      ...(launch.persistentRole
        ? { lifetime: 'persistent' as const, role: launch.persistentRole }
        : {}),
      sessionId: launch.workerSessionId,
      execution,
    },
    launch.projectRoot,
  );
  const result = await backend.start(requireExecution(record));
  // An unsent start is recorded and retired in this same write (updateWorkerExecution).
  const updated = await updateWorkerExecution(record, result, launch.projectRoot);
  if (result.startRefusal !== 'not_launched') return updated;
  // @sync-invariant none:local-only a start never sent to Orca leaves no custody and refuses with its cause
  throw new CleoError(
    ExitCode.SPAWN_VALIDATION_FAILED,
    `Orca worker-start was never sent: ${result.lastError ?? 'preflight failed'}`,
    {
      details: { field: 'recordId', recordId: updated.recordId },
      fix: 'Inspect orca status --json for the selected runtime and restore it, then spawn again; no Orca worker was launched and no execution custody was retained.',
    },
  );
}

/**
 * Observe a stored exact Dispatch after a CLI restart.
 * @remarks Only exact provider release proof closes physical resources; it never settles a CLEO task.
 * @param recordId - Existing local worker record id.
 * @param cwd - Owning CLEO project root.
 * @param backend - Process adapter for the recorded runtime.
 * @returns The record with a validated observation and a new CAS revision.
 * @example
 * ```ts
 * const observed = await observeOrcaWorker(record.recordId, projectRoot, backend);
 * ```
 */
export async function observeOrcaWorker(
  recordId: string,
  cwd: string,
  backend: OrcaExecutionAdapter,
): Promise<WorkerRecord> {
  const record = await loadOrcaWorker(recordId, cwd);
  const observed = await updateWorkerExecution(
    record,
    await backend.show(requireExecution(record)),
    cwd,
  );
  const settled = await settleOrcaWorkerResource(observed, cwd);
  await retireSettledOrcaWorkerSession(settled, cwd);
  await settleWorkerMailbox(settled, cwd);
  return settled;
}

/**
 * Retire an Orca worker's spawned session once its custody is over (T14690):
 * the dispatch's resources are released with exact proof, its worker_done
 * report is ingested, no retry successor shares the session, and the session
 * holds no claim on the task at all, or the task is closed (done or
 * cancelled). The first verified report releases only its dispatch's grant.
 * Even an expired follow-up claim on an open task keeps the checkout for a
 * retry. The next observation or `session gc --workers` handles retirement.
 * Never throws.
 *
 * @param record - The worker after its latest observation or report ingestion.
 * @param cwd - Owning project root.
 * @returns `true` when the session was retired.
 */
export async function retireSettledOrcaWorkerSession(
  record: WorkerRecord,
  cwd: string,
): Promise<boolean> {
  if (!record.sessionId || !record.resourceRelease || !record.report || record.retiredAt) {
    return false;
  }
  try {
    const { orcaCustodySettled, retireSpawnedWorkerSession } = await import(
      '../sessions/retire-worker-session.js'
    );
    if (!orcaCustodySettled(record.sessionId, await listWorkerRecords(cwd))) return false;
    const task = await (await getTaskAccessor(cwd)).loadSingleTask(record.taskId);
    const closed = task?.status === 'done' || task?.status === 'cancelled';
    // Any claim by this session, live or expired, keeps an open task's session
    // (a follow-up renews it, then retries).
    if (!closed && task?.claim?.sessionId === record.sessionId) return false;
    return await retireSpawnedWorkerSession(cwd, record.sessionId);
  } catch {
    return false;
  }
}

/**
 * Replay an issued or pre-reserved start request after a durable reservation.
 * @remarks A missing receipt never authorizes an unkeyed replacement; reserved
 * launches must still hold the original live claim and canonical checkout lock.
 * @param recordId - Exact pending worker record id.
 * @param cwd - Owning CLEO project root.
 * @param backend - Process adapter for the original runtime and caller.
 * @returns The same worker record with the replayed receipt.
 * @example
 * ```ts
 * const recovered = await recoverOrcaWorkerStart(record.recordId, projectRoot, backend);
 * ```
 */
export async function recoverOrcaWorkerStart(
  recordId: string,
  cwd: string,
  backend: OrcaExecutionAdapter,
): Promise<WorkerRecord> {
  const record = await loadOrcaWorker(recordId, cwd);
  const execution = requireExecution(record);
  if (
    !['outcome_unknown', 'launching'].includes(execution.state) ||
    !(execution.startRequestId || execution.startRequestKey) ||
    !execution.startBinding ||
    execution.failureCount >= 3
  ) {
    // @sync-invariant none:local-only only an issued or pre-reserved unresolved operation may be replayed
    throw new CleoError(
      ExitCode.SPAWN_VALIDATION_FAILED,
      'No recoverable start request is stored for this attempt.',
      {
        fix: 'Inspect its original receipt; an absent receipt never authorizes a replacement worker.',
      },
    );
  }
  if (execution.startRequestKey) await validatePreparedAssignment(execution.launch, recordId);
  const reserved = await updateWorkerExecution(record, { ...execution, state: 'launching' }, cwd);
  try {
    const result = await backend.replayStart({ ...execution, state: 'outcome_unknown' });
    return await updateWorkerExecution(reserved, result, cwd);
  } catch (error) {
    await updateWorkerExecution(
      reserved,
      { ...execution, state: 'outcome_unknown', lastError: String(error) },
      cwd,
    );
    throw error;
  }
}

/**
 * Retry a confirmed failed or stopped attempt on the same Orca Task and Run.
 * @remarks Atomically retires the predecessor and reserves its successor before launch;
 * uncertain outcomes and breaker history retain custody, claims and the checkout.
 * @param recordId - Exact predecessor record, with no remaining agent resources.
 * @param cwd - Owning CLEO project root.
 * @param backend - Adapter for the predecessor's runtime and caller.
 * @returns The durably reserved successor and its full launch receipt.
 * @example
 * ```ts
 * const successor = await retryOrcaWorker(record.recordId, projectRoot, backend);
 * ```
 */
export async function retryOrcaWorker(
  recordId: string,
  cwd: string,
  backend: OrcaExecutionAdapter,
): Promise<WorkerRecord> {
  const predecessor = await observeOrcaWorker(recordId, cwd, backend);
  const execution = requireExecution(predecessor);
  if (
    !execution.dispatchId ||
    !execution.runId ||
    !execution.orcaTaskId ||
    !['failed', 'stopped'].includes(execution.state) ||
    execution.resourceState !== 'stopped' ||
    execution.failureCount >= 3
  ) {
    // @sync-invariant none:local-only a retry cannot evade uncertain custody or the original Task's breaker
    throw new CleoError(
      ExitCode.SPAWN_VALIDATION_FAILED,
      'The predecessor has no confirmed resource-free failure or stop eligible for retry.',
      {
        fix: `Inspect its exact Dispatch with cleo orchestrate worker show ${recordId}; every read re-reads each helper named by the stored stop, so retry admits once the parent and all helpers are released. If the stop receipt was lost or carries no helper evidence, replay its reserved key with cleo orchestrate worker recover-stop ${recordId}. A helper still running or kept open must be stopped or released in Orca first (orca orchestration worker-stop|worker-release --dispatch <helper dispatch id from that receipt>).`,
      },
    );
  }
  await validatePreparedAssignment(execution.launch);
  const workspace = await backend.preflight(execution.launch, execution.context);
  if (
    workspace.workspaceId !== execution.workspaceId ||
    workspace.workspaceSelector !== execution.workspaceSelector
  ) {
    // @sync-invariant none:local-only retries must attach the original exact canonical workspace
    throw new CleoError(ExitCode.SPAWN_VALIDATION_FAILED, 'The retry workspace binding changed.', {
      fix: 'Resolve the original workspace explicitly; do not substitute another checkout.',
    });
  }
  await validatePreparedAssignment(execution.launch);
  const launch = {
    ...execution.launch,
    instanceId: newWorkerInstanceId(execution.launch.harness),
  };
  const retry: OrcaAttempt = {
    ...execution,
    revision: 0,
    launch,
    state: 'launching',
    dispatchId: null,
    retryOf: execution.dispatchId,
    startBinding: {
      runId: execution.runId,
      orcaTaskId: execution.orcaTaskId,
      retryOf: execution.dispatchId,
    },
    startRequestKey: randomUUID(),
    startRequestId: null,
    stopRequestKey: undefined,
    stopRequestId: null,
    resourceState: 'unknown',
    lastReceipt: null,
    lastError: null,
    observedAt: new Date().toISOString(),
  };
  const reserved = await recordWorker(
    { ...predecessor, instanceId: launch.instanceId, execution: retry },
    cwd,
    predecessor,
  );
  return updateWorkerExecution(reserved, await backend.start(retry), cwd);
}

/**
 * Read one archived or live output page.
 * @remarks Retired predecessors remain readable without changing custody.
 * Does not consume coordinator mail; callers retain the source-pinned cursor.
 * @param recordId - Exact worker record id.
 * @param cwd - Owning CLEO project root.
 * @param backend - Process adapter for the recorded runtime.
 * @param cursor - Cursor from the preceding output page, if any.
 * @returns Original bounded JSON receipt, including output and pagination.
 * @example
 * ```ts
 * const page = await readOrcaWorker(record.recordId, projectRoot, backend, undefined);
 * ```
 */
export async function readOrcaWorker(
  recordId: string,
  cwd: string,
  backend: OrcaExecutionAdapter,
  cursor?: string,
): Promise<string> {
  return backend.read(requireExecution(await loadOrcaWorker(recordId, cwd, true)), cursor);
}

/**
 * Ingest one current-dispatch report after an Orca wake, without accepting the task.
 * @param recordId - Exact open CLEO worker record.
 * @param cwd - Owning project root.
 * @param backend - Read-only report transport, injectable for fixtures.
 * @param messageId - Exact worker_done id supplied by the coordinator's wake.
 * @param mailboxClient - Report delivery port, injected by offline fixtures.
 * @returns The worker with its first durable canonical report and manifest link.
 * @throws For stale provenance, missing proof, unsuccessful work or an invalid manifest.
 * @remarks A verified worker report releases only its original task claim. It never changes task gates, invokes integration or emits SubagentStop.
 * @example
 * ```ts
 * const settled = await ingestOrcaWorkerReport(recordId, root, backend, messageId);
 * ```
 */
export async function ingestOrcaWorkerReport(
  recordId: string,
  cwd: string,
  backend: OrcaExecutionAdapter,
  messageId: string,
  mailboxClient: AgentMbxClient = createAgentMbxClient(),
): Promise<WorkerRecord> {
  const record = await loadOrcaWorker(recordId, cwd);
  const execution = requireExecution(record);
  const event = orcaWorkerDoneSchema.parse(await backend.readReport(execution, messageId));
  if (
    readDeclaredProjectIdentity(cwd)?.projectId !== execution.launch.projectId ||
    event.messageId !== messageId ||
    event.runtimeId !== execution.context.runtimeId ||
    event.runId !== execution.runId ||
    event.orcaTaskId !== execution.orcaTaskId ||
    event.dispatchId !== execution.dispatchId ||
    event.outcome !== 'succeeded'
  ) {
    // @sync-invariant none:local-only a failed or stale transport delivery cannot settle a successful report
    throw new EngineResultError({
      code: 'E_ORCA_REPORT_IDENTITY',
      message: 'No successful current-dispatch worker_done matches this worker.',
      fix: 'Inspect the exact worker record and original worker_done; retain failed or stale delivery as history.',
    });
  }
  if (record.report?.event.messageId === event.messageId) {
    if (JSON.stringify(record.report.event) !== JSON.stringify(event)) {
      // @sync-invariant none:local-only repeated event identity cannot replace its original transport bytes
      throw new EngineResultError({
        code: 'E_ORCA_REPORT_CONFLICT',
        message: 'The stored report event changed.',
        fix: 'Inspect the original durable report; do not overwrite it with a repeated event id.',
      });
    }
    await recordWorkerReport(record, record.report, cwd);
    return relayOrcaWorkerReport(recordId, cwd, mailboxClient);
  }
  // A different delivery of a stored report must still match its original bytes.
  // It no longer needs the worker's released grant and cannot touch a successor's.
  const task = record.report
    ? undefined
    : await (await getTaskAccessor(cwd)).loadSingleTask(record.taskId);
  if (
    !record.report &&
    (!task?.claim ||
      !isLiveClaim(task.claim) ||
      task.claim.sessionId !== record.sessionId ||
      task.claim.agentId !== record.agentId)
  ) {
    // @sync-invariant none:local-only a report cannot settle a reassigned or expired CLEO claim
    throw new EngineResultError({
      code: 'E_ORCA_REPORT_IDENTITY',
      message: 'The worker no longer owns the current CLEO task claim.',
      fix: 'Inspect the task and exact dispatch; a previous assignment cannot settle a replacement worker.',
    });
  }
  const file = isAbsolute(event.reportPath)
    ? relative(record.worktree, event.reportPath)
    : event.reportPath;
  const read = readContainedFile(record.worktree, file);
  if (read.status !== 'ok') {
    // @sync-invariant none:input-shape report pointers must name readable files contained in the assigned checkout
    throw new EngineResultError({
      code: 'E_ORCA_REPORT_FILE',
      message: `Canonical worker report is ${read.status}.`,
      fix: 'Supply worker_done with a report-path inside its assigned worktree; prose is not canonical report proof.',
    });
  }
  const check = checkWorkerReport(read.content);
  if (!check.ok) {
    // @sync-invariant none:input-shape every original report must satisfy the existing proof and word-count contract
    throw new EngineResultError({
      code: check.code,
      message: check.message,
      fix: check.fix,
      exitCode: check.exitCode,
    });
  }
  const parsed = parseReturnMessage(read.content);
  const contract = resolveSpawnReturnContract(execution.launch.protocol);
  if (
    !parsed?.entryId ||
    parsed.type !== contract.type ||
    !['complete', 'completed'].includes(parsed.status) ||
    check.report.blocker
  ) {
    // @sync-invariant none:input-shape successful transport cannot promote a blocked or partial report to completion
    throw new EngineResultError({
      code: 'E_ORCA_REPORT_OUTCOME',
      message: 'The report does not claim successful work under the assigned protocol.',
      fix: 'Keep partial and blocked work open; use the original protocol report and its actual outcome.',
    });
  }
  const [manifest] = await readManifestEntries(cwd, parsed.entryId);
  if (
    !manifest?.linked_tasks?.includes(record.taskId) ||
    manifest.status !== 'completed' ||
    manifest.agent_type !== contract.manifestType
  ) {
    // @sync-invariant none:local-only only an existing manifest for the exact task and protocol backs a complete report
    throw new EngineResultError({
      code: 'E_ORCA_REPORT_MANIFEST',
      message: 'No matching completed worker manifest backs this report.',
      fix: `Read back a completed ${contract.manifestType} manifest whose linked_tasks includes ${record.taskId}, and use its id in the report.`,
    });
  }
  await recordWorkerReport(
    record,
    {
      event,
      manifestId: manifest.id,
      manifestDigest: createHash('sha256').update(JSON.stringify(manifest)).digest('hex'),
      reportText: read.content,
      reportDigest: createHash('sha256').update(read.content).digest('hex'),
      ingestedAt: new Date().toISOString(),
    },
    cwd,
  );
  // The next worker may already own the task by the time cleanup runs.
  if (!record.report)
    await stopDispatchServers(cwd, record.taskId, execution.launch.workerSessionId);
  return relayOrcaWorkerReport(recordId, cwd, mailboxClient);
}

/**
 * Stop the supervised servers of a dispatch that reported worker_done (T15059).
 * Best-effort: a failure never blocks report ingestion.
 *
 * @param cwd - Owning project root.
 * @param taskId - The dispatch's task.
 * @param sessionId - Limit cleanup to this dispatch's worker after claim release.
 * @returns Ids of the jobs stopped.
 */
export async function stopDispatchServers(
  cwd: string,
  taskId: string,
  sessionId?: string,
): Promise<string[]> {
  try {
    const { stopSupervisedServers } = await import('../resources/supervised-server.js');
    return await stopSupervisedServers(
      cwd,
      sessionId === undefined ? taskId : { taskId, sessionId },
    );
  } catch {
    return [];
  }
}

/** Test seams for {@link relayOrcaWorkerReport}'s retry of a timed-out send. */
export type RelayRetryOptions = SendRetryOptions;

/**
 * Deliver a stored canonical report to its lead using the same durable AgentMBX key.
 * @param recordId - Worker whose original report and outbox are already persisted.
 * @param cwd - Owning project root.
 * @param client - Injected mailbox client; tests never contact a real mailbox.
 * @returns Its delivered receipt, or explicit pending delivery with a retry diagnostic.
 * @remarks Does not consume wakes, require live resources, accept work or release custody.
 * @example
 * ```ts
 * const delivered = await relayOrcaWorkerReport(recordId, root, mailboxClient);
 * ```
 */
export async function relayOrcaWorkerReport(
  recordId: string,
  cwd: string,
  client: AgentMbxClient = createAgentMbxClient(),
  retry?: RelayRetryOptions,
): Promise<WorkerRecord> {
  let record = await loadOrcaWorker(recordId, cwd, true);
  if (
    !record.report ||
    readDeclaredProjectIdentity(cwd)?.projectId !== record.execution?.launch.projectId
  ) {
    // @sync-invariant none:local-only only a validated report in the owning portable project can reach its lead
    throw new EngineResultError({
      code: 'E_ORCA_REPORT_DELIVERY',
      message: 'No validated report exists for this worker and project.',
      fix: 'Ingest the exact current worker_done before retrying report delivery.',
    });
  }
  if (!record.reportDelivery) record = await recordWorkerReport(record, record.report, cwd);
  const delivery = record.reportDelivery;
  if (!delivery || !record.report) {
    // @sync-invariant none:local-only no mailbox side effect is allowed without a durable outbox reservation
    throw new Error('No durable report delivery reservation exists.');
  }
  if (delivery.state === 'delivered') return record;
  let lastError: string | null = null;
  let messageId: string | null = null;
  let attempts = 0;
  try {
    if (!delivery.mailbox || !MBX_NAME.test(delivery.mailbox)) {
      lastError =
        'No valid lead mailbox was recorded; retain the report and restore its original lead routing.';
    } else {
      // T14807: the 3 s agentmbx limit (T14804) fails open, so a busy mailbox
      // database times a send out. A timed-out send is retried with backoff and
      // the SAME idempotency key (a send that landed is not duplicated); any
      // other answer, including a refusal, is final for this call.
      const sent = await sendWithRetry(
        await createProjectAgentMbxClient(cwd, client),
        {
          as: delivery.mailbox,
          to: delivery.mailbox,
          subject: `${record.taskId} worker report (${record.recordId}; ${record.report.event.messageId})`,
          body: record.report.reportText,
          kind: 'message',
          idempotencyKey: delivery.key,
        },
        retry,
      );
      attempts = sent.attempts;
      const result = sent.outcome;
      if (result.ok) messageId = result.value.id;
      lastError = result.ok
        ? messageId
          ? null
          : 'AgentMBX returned no message id; retry the stored idempotency key.'
        : result.warning;
    }
  } catch (error) {
    lastError = String(error);
  }
  if (!messageId && lastError !== null && (attempts > 1 || isMbxTimeoutWarning(lastError))) {
    // Keep the diagnostic code. A timeout can follow a committed send.
    lastError =
      'UNDELIVERED: mailbox delivery unconfirmed for worker report ' +
      record.taskId +
      ' after ' +
      Math.max(attempts, 1) +
      (attempts > 1 ? ' attempts (' : ' attempt (') +
      lastError +
      '). Retry the stored report with the same key using cleo orchestrate worker relay-report ' +
      record.recordId;
  }
  return recordWorkerReportDelivery(
    recordId,
    {
      ...delivery,
      state: messageId ? 'delivered' : 'pending',
      messageId,
      deliveredAt: messageId ? new Date().toISOString() : null,
      lastError,
    },
    cwd,
  );
}

/**
 * Explicit cancellation of an exact attempt. stop_unknown fences another stop;
 * neither a stopped result nor a launch hint disposes a checkout or closes a task.
 * @remarks Requires an explicit cancellation request; uncertainty retains custody.
 * The stop key is reserved before the send, so a lost receipt still replays exactly.
 * @param recordId - Exact worker record id to cancel.
 * @param cwd - Owning CLEO project root.
 * @param backend - Process adapter for the recorded runtime.
 * @returns The persisted stop receipt, including an unresolved stop_unknown.
 * @example
 * ```ts
 * const stopped = await stopOrcaWorker(record.recordId, projectRoot, backend);
 * ```
 */
export async function stopOrcaWorker(
  recordId: string,
  cwd: string,
  backend: OrcaExecutionAdapter,
): Promise<WorkerRecord> {
  const record = await loadOrcaWorker(recordId, cwd);
  const execution = requireExecution(record);
  if (!execution.dispatchId || !execution.runId || !execution.orcaTaskId) {
    // @sync-invariant none:local-only an unresolved start with no exact dispatch cannot authorize cancellation
    throw new CleoError(
      ExitCode.SPAWN_VALIDATION_FAILED,
      'No exact Dispatch binding is stored for cancellation.',
      { fix: 'Recover the original issued start request before requesting a guarded stop.' },
    );
  }
  if (['stop_pending', 'stop_unknown', 'stopped'].includes(execution.state)) {
    // @sync-invariant none:local-only an uncertain stop cannot be replaced by another unkeyed stop
    throw new CleoError(
      ExitCode.SPAWN_VALIDATION_FAILED,
      'The stored stop is already sent or settled.',
      {
        fix: 'Inspect the exact Dispatch and original stop request; do not repeat cancellation blindly.',
      },
    );
  }
  const reserved = await updateWorkerExecution(
    record,
    { ...execution, state: 'stop_pending', stopRequestKey: randomUUID() },
    cwd,
  );
  return updateWorkerExecution(reserved, await backend.stop(requireExecution(reserved)), cwd);
}

/**
 * Replay a previously issued or reserved uncertain cancellation after a CLI restart.
 * @remarks The reserved stop key replays every send, so a lost stop receipt without
 * an issued id remains replayable; a record with neither stays fenced and is never
 * sent a fresh unkeyed stop.
 * @param recordId - Exact open worker record containing the issued stop request.
 * @param cwd - Owning CLEO project root.
 * @param backend - Adapter for the original runtime and caller.
 * @returns The same record with its replayed stop receipt.
 * @example
 * ```ts
 * const recovered = await recoverOrcaWorkerStop(record.recordId, projectRoot, backend);
 * ```
 */
export async function recoverOrcaWorkerStop(
  recordId: string,
  cwd: string,
  backend: OrcaExecutionAdapter,
): Promise<WorkerRecord> {
  const record = await loadOrcaWorker(recordId, cwd);
  const execution = requireExecution(record);
  if (
    !['stop_unknown', 'stop_pending'].includes(execution.state) ||
    !(execution.stopRequestId ?? execution.stopRequestKey)
  ) {
    // @sync-invariant none:local-only only the original issued cancellation may be replayed
    throw new CleoError(
      ExitCode.SPAWN_VALIDATION_FAILED,
      'No recoverable stop request is stored for this attempt.',
      { fix: 'Inspect the exact Dispatch and original receipt; do not repeat an unkeyed stop.' },
    );
  }
  const reserved = await updateWorkerExecution(
    record,
    { ...execution, state: 'stop_pending' },
    cwd,
  );
  try {
    const result = await backend.replayStop({ ...execution, state: 'stop_unknown' });
    return await updateWorkerExecution(reserved, result, cwd);
  } catch (error) {
    await updateWorkerExecution(
      reserved,
      { ...execution, state: 'stop_unknown', lastError: String(error) },
      cwd,
    );
    throw error;
  }
}

/**
 * Inspect or recover an exact durable worker through the supplied execution port.
 * @remarks Every invocation reloads the record; no current environment, newest
 * Run, native PID or launch status can replace its saved dispatch addressing.
 * @param request - Exact record, operation and optional source-pinned read cursor.
 * @param cwd - Owning CLEO project root.
 * @param backend - Process adapter, injected at the CLI boundary.
 * @param mailboxClient - AgentMBX port for the recorded lead's logical report delivery.
 * @returns The persisted record or original output receipt, or an actionable refusal.
 * @example
 * ```ts
 * const request: OrcaWorkerRequest = { action: 'show', recordId };
 * const result = await orchestrateOrcaWorker(request, root, backend);
 * ```
 */
export async function orchestrateOrcaWorker(
  request: OrcaWorkerRequest,
  cwd: string,
  backend: OrcaExecutionAdapter,
  mailboxClient: AgentMbxClient = createAgentMbxClient(),
): Promise<EngineResult<WorkerRecord | string>> {
  const parsed = orcaWorkerRequestSchema.safeParse(request);
  if (!parsed.success) {
    // @sync-invariant none:input-shape an invalid supervision request cannot reach the execution port
    return engineError('E_INVALID_INPUT', parsed.error.message, {
      exitCode: ExitCode.VALIDATION_ERROR,
      fix: 'Use cleo orchestrate worker --help; read alone accepts a source-pinned cursor.',
    });
  }
  const { action, recordId, cursor, messageId } = parsed.data;
  const operations = {
    show: observeOrcaWorker,
    read: readOrcaWorker,
    'recover-start': recoverOrcaWorkerStart,
    'recover-stop': recoverOrcaWorkerStop,
    retry: retryOrcaWorker,
    stop: stopOrcaWorker,
  };
  try {
    if (action === 'ingest-report') {
      return {
        success: true,
        data: await ingestOrcaWorkerReport(recordId, cwd, backend, messageId ?? '', mailboxClient),
      };
    }
    if (action === 'relay-report')
      return { success: true, data: await relayOrcaWorkerReport(recordId, cwd, mailboxClient) };
    return { success: true, data: await operations[action](recordId, cwd, backend, cursor) };
  } catch (error) {
    const code =
      error instanceof CleoError
        ? error.toLAFSError().code
        : error instanceof Error && 'code' in error && typeof error.code === 'string'
          ? error.code
          : 'E_ORCA_WORKER_FAILED';
    const fix =
      error instanceof Error && 'fix' in error && typeof error.fix === 'string'
        ? error.fix
        : `Inspect the stored record ${recordId} with cleo orchestrate status; retain its claim and worktree until its exact operation is resolved.`;
    // @sync-invariant none:local-only refused recovery retains the original durable custody
    return engineError(code, error instanceof Error ? error.message : String(error), {
      exitCode:
        error instanceof CleoError
          ? error.code
          : error instanceof EngineResultError
            ? error.exitCode
            : ExitCode.SPAWN_VALIDATION_FAILED,
      fix,
      details: { recordId, action },
    });
  }
}

async function loadOrcaWorker(
  recordId: string,
  cwd: string,
  includeRetired = false,
): Promise<WorkerRecord> {
  const record = (await listWorkerRecords(cwd, true)).find(
    (candidate) => candidate.recordId === recordId,
  );
  if (!record?.execution || (!includeRetired && !isCurrentOrcaWorker(record))) {
    // @sync-invariant none:local-only only archived output reads may address a retired attempt
    throw new CleoError(
      ExitCode.SPAWN_VALIDATION_FAILED,
      `No ${includeRetired ? '' : 'open '}Orca worker record matches that id.`,
      { fix: 'Inspect the existing worker records and use the exact record id.' },
    );
  }
  return record;
}

function requireExecution(record: WorkerRecord): OrcaAttempt {
  if (!record.execution) {
    // @sync-invariant none:local-only native process records are never adopted as Orca attempts
    throw new CleoError(ExitCode.SPAWN_VALIDATION_FAILED, 'Worker record has no Orca binding.', {
      fix: 'Use its recorded execution backend.',
    });
  }
  if (
    createHash('sha256').update(record.execution.launch.prompt).digest('hex') !==
    record.execution.promptDigest
  ) {
    // @sync-invariant none:local-only recovery must replay the original prepared prompt bytes
    throw new CleoError(
      ExitCode.SPAWN_VALIDATION_FAILED,
      'The stored prompt no longer matches its launch digest.',
      { fix: 'Retain custody and inspect the original prepared assignment before recovery.' },
    );
  }
  return record.execution;
}

/** Recheck custody after read-only host preflight, which may outlive a claim. */
async function validatePreparedAssignment(launch: OrcaLaunch, recordId?: string): Promise<void> {
  const expectedPath = resolveTaskWorktreePath(
    computeProjectHash(launch.projectRoot),
    launch.taskId,
  );
  const lock = readWorktreeTaskLock(launch.projectHash, launch.taskId);
  const task = await (await getTaskAccessor(launch.projectRoot)).loadSingleTask(launch.taskId);
  if (
    readDeclaredProjectIdentity(launch.projectRoot)?.projectId !== launch.projectId ||
    launch.worktreePath !== expectedPath ||
    realpathSync(launch.worktreePath) !== expectedPath ||
    launch.projectHash !== computeProjectHash(launch.projectRoot) ||
    launch.worktreeBranch !== `task/${launch.taskId}` ||
    !lock ||
    lock.token !== launch.lockToken ||
    lock.sessionId !== launch.workerSessionId ||
    lock.agentId !== launch.agentId ||
    !task?.claim ||
    !isLiveClaim(task.claim) ||
    task.claim.sessionId !== launch.workerSessionId ||
    task.claim.agentId !== launch.agentId
  ) {
    // @sync-invariant none:local-only an Orca launch must retain the canonical checkout and its allocated claim
    throw new CleoError(
      ExitCode.SPAWN_VALIDATION_FAILED,
      'The canonical worktree, lock or allocated task claim is unproven.',
      {
        fix: recordId
          ? `Retain this reserved dispatch and its checkout. If only the lease expired, renew the original holder with CLEO_SESSION_ID=${launch.workerSessionId} cleo claim ${launch.taskId} --renew --agent ${launch.agentId}, then run cleo orchestrate worker recover-start ${recordId}. If the claim or lock changed, reconcile the original assignment before recovery; do not spawn a replacement.`
          : 'Prepare the task once through cleo orchestrate spawn and pass its exact worker identity and lock receipt.',
      },
    );
  }
}
