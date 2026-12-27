/**
 * Passive local Orca dispatch evidence. No claims, restart decisions or mail reads.
 * @packageDocumentation
 */
import { hash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type {
  OrcaActiveWorkerFailure,
  OrcaActiveWorkerPage,
  OrcaAttempt,
  OrcaWorkerReport,
} from '@cleocode/contracts/orca-execution.js';
import { readDeclaredProjectIdentity } from '@cleocode/paths';
import { engineError, engineSuccess } from '../engine-result.js';
import {
  isCurrentOrcaWorker,
  listWorkerRecords,
  type WorkerRecord,
  workerReportKey,
} from '../orchestrate/worker-records.js';

type Row = NonNullable<OrcaActiveWorkerPage['result']['workers'][number]>;

/** A path can scope an external dispatch, but cannot establish a CLEO task binding. */
function workspacePath(id: string) {
  if (isAbsolute(id)) return id;
  const delimiter = id.indexOf('::');
  if (delimiter < 1) return null;
  const path = id.slice(delimiter + 2);
  return isAbsolute(path) ? path : null;
}

/** Newest released finished workers to list; the rest are counted. */
const RELEASED_LIMIT = 10;
const RELEASE_WINDOW_MS = 24 * 60 * 60 * 1000;

function workerRead(cursor: string) {
  return {
    command: 'cleo session board --workers --cursor ' + cursor,
    mcp: 'cleo_session_board',
    params: { workers: true, cursor },
  };
}

/** A matching send receipt proves mailbox acceptance only. A timeout can leave a committed send pending. */
function reportRelay({ report, reportDelivery: delivery, leadMailbox }: WorkerRecord) {
  if (
    !report ||
    !delivery ||
    !leadMailbox ||
    delivery.mailbox !== leadMailbox ||
    delivery.key !== workerReportKey(report.event)
  )
    return 'unknown';
  if (delivery.state === 'pending')
    return delivery.messageId === null && delivery.deliveredAt === null ? 'pending' : 'unknown';
  return delivery.state === 'delivered' &&
    delivery.messageId &&
    delivery.deliveredAt &&
    delivery.lastError === null
    ? 'accepted'
    : 'unknown';
}

/** Keep the manifest pointer, never worker prose or mail. Only finished workers add the path. */
function lastReport(
  report: OrcaWorkerReport | undefined,
  { dispatchId, runId, orcaTaskId }: Pick<OrcaAttempt, 'dispatchId' | 'runId' | 'orcaTaskId'>,
  runtimeId: string,
  gaps: Set<string>,
) {
  if (!report) return null;
  const { event, manifestId, ingestedAt } = report;
  if (
    event.runtimeId !== runtimeId ||
    event.dispatchId !== dispatchId ||
    event.runId !== runId ||
    event.orcaTaskId !== orcaTaskId
  ) {
    gaps.add('report-mismatch');
    return null;
  }
  return { manifestId, ingestedAt, outcome: event.outcome };
}

/** Whether the saved launch still describes the record that holds it. */
function launchMatches(record: WorkerRecord, { launch }: OrcaAttempt) {
  return (
    launch.taskId === record.taskId &&
    launch.workerSessionId === record.sessionId &&
    launch.worktreePath === record.worktree &&
    launch.harness === record.provider &&
    launch.instanceId === record.instanceId &&
    launch.agentId === record.agentId
  );
}

async function projectWorkers(
  root: string,
  page: OrcaActiveWorkerPage,
  cursor?: string,
  governed?: string | null,
) {
  const releaseCursor = cursor?.startsWith('releases.') ? cursor : undefined;
  const { result, _meta } = page;
  const projectId = readDeclaredProjectIdentity(root)?.projectId;
  const gaps = new Set<string>();
  if (!projectId) gaps.add('project-identity-unavailable');
  if (result.scope.source !== 'all') gaps.add('limited-run-scope');
  if (result.warnings) gaps.add('orca-warning');
  if (result.page.hasMore || result.page.nextCursor || result.page.total !== result.workers.length)
    gaps.add('incomplete-page');

  // Only a local record establishes task identity. A Git worktree can
  // establish project membership, even if its task binding was lost.
  let recordGap = projectId ? undefined : 'project-identity-unavailable';
  const records = await listWorkerRecords(root, (id) => {
    recordGap = 'records-incomplete';
    gaps.add('unreadable-worker:' + id);
  }).catch(() => {
    recordGap = 'records-unavailable';
    gaps.add(recordGap);
    return [];
  });
  // A spawn can predate job registration. Index only assignments from this project.
  const current = new Map<string, WorkerRecord>();
  // A retry retires custody, but cannot supply the predecessor's missing report.
  const retired = new Map<string, WorkerRecord>();
  // Dispatch lookup can be ambiguous. Reconcile every saved record independently.
  const assignments: [string, WorkerRecord][] = [];
  const retiredReleases: [string, WorkerRecord][] = [];
  const retries = new Map<string, WorkerRecord | null>();
  // A lost start receipt leaves a saved assignment that no dispatch ID can check.
  const lost: { record: WorkerRecord; attempt: OrcaAttempt }[] = [];
  const conflicts = new Map<string, string>();
  for (const record of records) {
    const a = record.execution;
    if (!projectId || a?.launch.projectId !== projectId || a.launch.projectRoot !== root) continue;
    const { dispatchId } = a;
    if (a.retryOf) retries.set(a.retryOf, retries.has(a.retryOf) ? null : record);
    if (dispatchId && (current.has(dispatchId) || retired.has(dispatchId)))
      conflicts.set(dispatchId, 'ambiguous-binding');
    if (!isCurrentOrcaWorker(record)) {
      if (dispatchId) retired.set(dispatchId, record);
      if (dispatchId && record.resourceRelease) retiredReleases.push([dispatchId, record]);
      // The same runtime can show retired dispatches still active. Its absent
      // retired attempts no longer own assignments. A new runtime cannot do that.
      if (
        dispatchId &&
        !record.resourceRelease &&
        a.context.runtimeId !== _meta.runtimeId &&
        !lastReport(record.report, a, a.context.runtimeId, gaps)
      )
        assignments.push([dispatchId, record]);
      continue;
    }
    if (!dispatchId) {
      // A start refusal proves that Orca created no dispatch.
      if (!a.startRefusal) lost.push({ record, attempt: a });
      continue;
    }
    if (!conflicts.has(dispatchId) && !launchMatches(record, a))
      conflicts.set(dispatchId, 'spawn-mismatch');
    current.set(dispatchId, record);
    assignments.push([dispatchId, record]);
  }
  // Canonical paths establish project membership only. A missing checkout
  // keeps its lexical path so that a listed worker cannot silently disappear.
  const canonical = (path: string) => {
    try {
      return realpathSync(path);
    } catch {
      return resolve(path);
    }
  };
  let linked: Set<string> | undefined;
  async function linkedWorkspace(path: string) {
    if (!linked) {
      linked = new Set();
      try {
        const { readResumeCheckouts } = await import('./resume-git.js');
        const { checkouts: entries } = await readResumeCheckouts(root);
        // A nested project must never inherit a parent repository's other worktrees.
        const paths = new Set(entries.map((entry) => canonical(entry.path)));
        if (paths.has(canonical(root))) linked = paths;
        else gaps.add('worktrees-unavailable');
      } catch {
        gaps.add('worktrees-unavailable');
      }
    }
    return linked.has(canonical(path));
  }
  const counts = new Map<string, number>();
  for (const row of result.workers) {
    if (row) counts.set(row.dispatchId, (counts.get(row.dispatchId) ?? 0) + 1);
  }
  const duplicates = new Set<string>();
  const releasedActive = new Set<string>();
  async function project(row: Row) {
    const { projection: p, dispatchId, runId, taskId: orcaTaskId } = row;
    if (p.host.kind !== 'local') {
      gaps.add('unexpected-host');
      return;
    }
    const path = workspacePath(p.workspace.id);
    const active = current.get(dispatchId);
    const saved = active ?? retired.get(dispatchId);
    if (counts.get(dispatchId) !== 1) {
      // Never choose one observation's task, stage or workspace over another's.
      if (duplicates.has(dispatchId)) return;
      if (!saved) {
        if (p.workspace.kind !== 'folder_or_worktree' || !path) return;
        if (path !== root && !(await linkedWorkspace(path))) return;
      }
      duplicates.add(dispatchId);
      return {
        dispatchId,
        binding: 'ambiguous',
        bindingReason: 'duplicate-dispatch',
        liveness: 'unverifiable',
      };
    }
    const a = saved?.execution;
    const match =
      saved &&
      a &&
      !conflicts.has(dispatchId) &&
      launchMatches(saved, a) &&
      a.context.runtimeId === _meta.runtimeId &&
      a.workspaceId === p.workspace.id &&
      a.runId === runId &&
      a.orcaTaskId === orcaTaskId &&
      (!path || path === saved.worktree);
    if (saved && !match && !conflicts.has(dispatchId)) conflicts.set(dispatchId, 'spawn-mismatch');
    const conflict = conflicts.get(dispatchId);
    // A shared workspace never binds a task, but it rules out calling the dispatch new.
    const possible =
      !saved &&
      lost.some(
        ({ attempt }) =>
          attempt.context.runtimeId === _meta.runtimeId &&
          attempt.workspaceId === p.workspace.id &&
          (!attempt.runId || attempt.runId === runId) &&
          (!attempt.orcaTaskId || attempt.orcaTaskId === orcaTaskId),
      );
    if (!match && !possible && (p.workspace.kind !== 'folder_or_worktree' || !path)) {
      gaps.add('unknown-workspace');
      return;
    }
    // A known workspace with no task binding is still a fully observed
    // dispatch. Its binding and workspace both participate in the cursor.
    const linkedPath = match || path === root || (path !== null && (await linkedWorkspace(path)));
    // A saved spawn already ties its workspace to this project, linked or not.
    if (!linkedPath && !possible) return;
    const unbound = recordGap ?? (possible ? 'possible-lost-start' : 'missing-spawn-record');
    const released = match && saved.resourceRelease;
    if (released) releasedActive.add(dispatchId);
    const retiredLive = !active && !released;
    const report = match ? lastReport(saved.report, a, _meta.runtimeId, gaps) : null;
    return {
      dispatchId,
      runId,
      orcaTaskId,
      bindingReason: match ? (retiredLive ? 'retired-but-live' : undefined) : (conflict ?? unbound),
      ...(match
        ? {
            binding: released ? 'released-but-active' : active ? 'verified' : 'retired',
            taskId: saved.taskId,
            recordId: saved.recordId,
            harness: a.launch.harness,
            worktree: saved.worktree,
            lastReport: report && { ...report, mbxRelay: reportRelay(saved) },
          }
        : { binding: conflict === 'ambiguous-binding' ? 'ambiguous' : 'unbound' }),
      ...(!linkedPath && {
        worktree: path && !gaps.has('worktrees-unavailable') ? 'unlinked' : 'unknown',
      }),
      provider: p.provider.id,
      process: p.stage.worker,
      dispatch: p.stage.dispatch,
      detail: p.stage.detail ?? null,
      activity: p.stage.activity ?? 'unknown',
      liveness: p.liveness.verdict,
      ...(p.liveness.reason && { reason: p.liveness.reason }),
      outcome: p.outcome,
    };
  }
  const scoped = [];
  for (const row of result.workers) {
    if (!row || counts.get(row.dispatchId) !== 1) gaps.add('invalid-or-duplicate-dispatch');
    if (!row) continue;
    const item = await project(row);
    if (item) scoped.push({ worker: item, workspace: row.projection.workspace });
  }
  scoped.sort(({ worker: a }, { worker: b }) =>
    a.dispatchId < b.dispatchId ? -1 : a.dispatchId > b.dispatchId ? 1 : 0,
  );
  const workers = scoped.map(({ worker }) => worker);
  const unverifiable = new Set([...conflicts.keys(), ...releasedActive]);
  for (const reason of conflicts.values()) gaps.add(reason);
  for (const worker of workers) {
    if (
      worker.liveness === 'unverifiable' ||
      worker.bindingReason === 'possible-lost-start' ||
      (recordGap && worker.binding === 'unbound')
    )
      unverifiable.add(worker.dispatchId);
  }
  // An incomplete inventory cannot prove absence. Gaps found below concern one
  // saved assignment, so they do not hide what is known about the others.
  const absenceProven = !gaps.size;
  // A release contradicts one active row, not the absence of its retry.
  if (releasedActive.size) gaps.add('released-but-active');
  const missing = [];
  const finished = [];
  const released = [];
  const unreported = [];
  const live = new Set(
    workers
      .filter((w) => w.binding === 'verified' && w.liveness === 'live')
      .map((w) => w.dispatchId),
  );
  const superseded = [];
  const retryEvidence = [];
  // Only an exact active row already carries its current release evidence. A duplicate
  // Orca row or a reused ID from another runtime cannot stand in for it.
  for (const [dispatchId, record] of assignments) {
    const { execution, recordId, taskId, resourceRelease } = record;
    if (resourceRelease ? releasedActive.has(dispatchId) : counts.has(dispatchId)) continue;
    // A release receipt proves the exit, even after Orca restarts under a new runtime.
    const runtimeId = resourceRelease ? execution?.context.runtimeId : _meta.runtimeId;
    if (!execution || !runtimeId || execution.context.runtimeId !== runtimeId) {
      unverifiable.add(dispatchId);
      // An explicit review can acknowledge lost history, never infer an exit or
      // act on a matching task ID. Require the original retry reservation and
      // a live successor or its exact release and report after it left the roster.
      const next = retries.get(dispatchId);
      const retry = next?.execution;
      if (
        absenceProven &&
        execution &&
        record.retiredAt &&
        !record.report &&
        !resourceRelease &&
        execution.resourceState === 'stopped' &&
        ['failed', 'stopped'].includes(execution.state) &&
        execution.runId &&
        execution.orcaTaskId &&
        launchMatches(record, execution) &&
        next &&
        next.recordId !== recordId &&
        retry?.dispatchId &&
        (live.has(retry.dispatchId) ||
          (!counts.has(retry.dispatchId) &&
            current.get(retry.dispatchId) === next &&
            next.resourceRelease?.dispatchId === retry.dispatchId &&
            retry.resourceState === 'stopped' &&
            retry.lastReceipt === next.resourceRelease.receipt &&
            hash('sha256', retry.lastReceipt, 'hex') === next.resourceRelease.receiptDigest &&
            lastReport(next.report, retry, retry.context.runtimeId, gaps))) &&
        retry.startBinding?.retryOf === dispatchId &&
        retry.startBinding.runId === execution.runId &&
        retry.runId === execution.runId &&
        retry.startBinding.orcaTaskId === execution.orcaTaskId &&
        retry.orcaTaskId === execution.orcaTaskId &&
        retry.workspaceId === execution.workspaceId &&
        retry.workspaceSelector === execution.workspaceSelector &&
        retry.promptDigest === execution.promptDigest &&
        retry.launch.instanceId !== execution.launch.instanceId &&
        JSON.stringify({ ...retry.launch, instanceId: execution.launch.instanceId }) ===
          JSON.stringify(execution.launch) &&
        JSON.stringify({ ...retry.context, runtimeId: execution.context.runtimeId }) ===
          JSON.stringify(execution.context)
      ) {
        superseded.push({ taskId, recordId, dispatchId, retry: retry.dispatchId, exit: 'unknown' });
        // Bind even the private assignment details without returning them.
        retryEvidence.push([
          record.retiredAt,
          execution,
          retry,
          next.resourceRelease?.receiptDigest,
          next.resourceRelease?.releasedAt,
          next.report?.manifestId,
        ]);
        continue;
      }
      gaps.add('prior-runtime-unreleased');
      continue;
    }
    const assignment = { dispatchId, runId: execution.runId, taskId, recordId };
    const report = lastReport(record.report, execution, runtimeId, gaps);
    if (report) {
      const reportPath = record.report?.event.reportPath;
      const mbxRelay = conflicts.has(dispatchId) ? 'unknown' : reportRelay(record);
      const entry = { ...assignment, lastReport: { ...report, reportPath, mbxRelay } };
      if (resourceRelease) released.push({ entry, releasedAt: resourceRelease.releasedAt });
      else finished.push(entry);
    } else if (resourceRelease) {
      // A missing report is never proof of no work, so each one is listed, however many.
      unreported.push({
        ...assignment,
        status: 'released, no report',
        lastReport: null,
        command: 'cleo orchestrate worker read ' + recordId,
      });
    } else missing.push(assignment);
  }
  // Match the immediate retry, even when it was itself retried or never got a
  // dispatch receipt. Never infer a successor from the task or row order alone.
  for (const [dispatchId, record] of retiredReleases) {
    const a = record.execution;
    if (!a || !record.resourceRelease) continue;
    if (lastReport(record.report, a, a.context.runtimeId, gaps)) continue;
    const next = retries.get(dispatchId);
    const retry = next?.execution;
    const successor =
      next &&
      retry &&
      conflicts.get(dispatchId) !== 'ambiguous-binding' &&
      (!retry.dispatchId || conflicts.get(retry.dispatchId) !== 'ambiguous-binding') &&
      record.resourceRelease.dispatchId === dispatchId &&
      launchMatches(record, a) &&
      launchMatches(next, retry) &&
      next.taskId === record.taskId &&
      next.sessionId === record.sessionId &&
      retry.context.runtimeId === a.context.runtimeId &&
      retry.workspaceId === a.workspaceId &&
      retry.runId === a.runId &&
      retry.orcaTaskId === a.orcaTaskId &&
      retry.dispatchId !== dispatchId
        ? { recordId: next.recordId, dispatchId: retry.dispatchId }
        : null;
    if (!successor) gaps.add('retry-mismatch');
    unreported.push({
      dispatchId,
      runId: a.runId,
      taskId: record.taskId,
      recordId: record.recordId,
      status: 'retired-unreported',
      successor,
      lastReport: null,
      command: 'cleo orchestrate worker read ' + record.recordId,
    });
  }
  // Only the reported history is paged. Bind the offset to every visible
  // release so insertions and corrections cannot silently skip a record.
  const ordered = released.sort(
    (a, b) =>
      b.releasedAt.localeCompare(a.releasedAt) || a.entry.recordId.localeCompare(b.entry.recordId),
  );
  const history =
    ordered.length > RELEASED_LIMIT
      ? hash('sha256', JSON.stringify([root, projectId, _meta.runtimeId, ordered]), 'base64url')
      : null;
  if (lost.length) gaps.add('missing-dispatch-id');
  // Only properly dated reported releases can age out. A release without
  // a matching report never enters this window, regardless of its age.
  const cutoff = Date.now() - RELEASE_WINDOW_MS;
  const lastRelevant = history
    ? ordered.findLastIndex(({ releasedAt }) => {
        const date = Date.parse(releasedAt);
        return !(date < cutoff && new Date(date).toISOString() === releasedAt);
      })
    : -1;
  if (lastRelevant >= RELEASED_LIMIT) gaps.add('releases-omitted');
  const pageToken = (start: number) =>
    'releases.' + start + '.' + hash('sha256', history + ':' + start, 'base64url');
  const offset = releaseCursor ? Number(releaseCursor.split('.')[1]) : 0;
  if (
    releaseCursor &&
    (offset < RELEASED_LIMIT ||
      offset >= ordered.length ||
      offset % RELEASED_LIMIT !== 0 ||
      releaseCursor !== pageToken(offset))
  )
    return null;
  const end = offset + RELEASED_LIMIT;
  const recent = ordered.slice(offset, end).map(({ entry }) => entry);
  const finishedOmitted = ordered.length > end && {
    count: ordered.length - end,
    historicalOnly: lastRelevant < end,
    ...workerRead(pageToken(end)),
  };
  if (releaseCursor) {
    return {
      section: 'released',
      coverage: 'partial',
      gaps: [...gaps],
      recheckCursor: null,
      finished: recent,
      ...(finishedOmitted && { finishedOmitted }),
    };
  }
  // Release receipts stand on their own, so an incomplete Orca inventory does not hide them.
  const exited = [...unreported, ...recent];
  const reconciliation = {
    new: recordGap
      ? null
      : workers.flatMap(({ dispatchId: id, bindingReason }) =>
          bindingReason === 'missing-spawn-record' ? [id] : [],
        ),
    missing: absenceProven ? missing : null,
    finished: absenceProven ? [...finished, ...exited] : exited.length ? exited : null,
    ...(finishedOmitted && { finishedOmitted }),
    ...(superseded.length && { superseded }),
    retired: workers.flatMap(({ binding, dispatchId }) =>
      binding === 'retired' || (releasedActive.has(dispatchId) && retired.has(dispatchId))
        ? [dispatchId]
        : [],
    ),
    unverifiable: [...unverifiable].sort(),
    unverifiableRecords: lost.map(({ record: { recordId, taskId } }) => ({
      recordId,
      taskId,
      reason: 'missing-dispatch-id',
    })),
  };
  // A new workspace can reuse an old path. Bind it without disclosing its ID.
  if (governed === null) gaps.add('governed-runs-unverified');
  const snapshot = JSON.stringify([
    root,
    projectId,
    _meta.runtimeId,
    scoped,
    reconciliation,
    ...(governed ? [governed] : []),
    ...retryEvidence,
  ]);
  const recheck = 'workers.' + hash('sha256', snapshot, 'base64url');
  const canReview = superseded.length > 0 && !gaps.size;
  const review = canReview
    ? 'ack-retries.' + hash('sha256', 'review:' + snapshot, 'base64url')
    : null;
  const acknowledged = canReview && (cursor === review || cursor === recheck);
  if (cursor?.startsWith('ack-retries.') && !acknowledged) return null;
  if (superseded.length && !acknowledged) gaps.add('prior-runtime-unreleased');
  const complete = unreported.length
    ? 'complete, ' + unreported.length + ' without report'
    : 'complete';
  return {
    coverage: gaps.size ? 'partial' : complete,
    gaps: [...gaps],
    workers,
    reconciliation,
    ...(review && !acknowledged && { reviewRetries: workerRead(review) }),
    ...(acknowledged && { retriesAcknowledged: true }),
    recheckCursor: gaps.size ? null : recheck,
  };
}

/**
 * Read the active local Orca roster for this project, optionally rechecking an
 * earlier complete read. Workers include local active dispatches linked by a
 * saved launch or project workspace. A release still listed active prevents reuse.
 * Complete coverage describes the local inventory, not every binding. Only
 * a complete scan can show absent current-runtime assignments as missing
 * or reported without release. Unreleased assignments from earlier runtimes
 * are unverifiable by dispatch ID and prevent reuse. Starts without a receipt
 * or a definitive refusal appear in unverifiableRecords and block reuse.
 *
 * A repeated local dispatch appears once, as ambiguous, without task or stage.
 * A current release on an exact active row appears there. Otherwise reconciliation
 * shows the ten newest reported current releases. Only omitted releases within
 * 24 hours or with uncertain dates block reuse. Further read-only pages
 * are partial evidence, never a roster recheck. The board lists unreported
 * releases including retired attempts and their exact retry
 * even if Orca still lists the predecessor, repeats a row or changes runtime.
 * Duplicate saved identities prevent attribution. Retired attempts with a
 * matching report appear only while listed active and do not contribute
 * to the release count. Prior-runtime attempts lacking both a report and
 * a release remain unverifiable even after retirement. A same-runtime retired
 * attempt with neither is excluded when absent from the roster. Review a
 * verified live or released and reported retry with reviewRetries for this snapshot
 * only. Retain its recheck cursor. No worker record or exit evidence changes.
 * Heartbeat times and unrelated workspaces do not replay it.
 * @internal
 * @task T15592
 */
export async function readResumeWorkers(
  projectRoot: string,
  read: (root: string) => Promise<OrcaActiveWorkerPage | OrcaActiveWorkerFailure>,
  cursor?: string,
) {
  // Release pages show history only. Current runs are a separate source,
  // available even if Orca is down. Never count a lease as a dispatch.
  const local = cursor?.startsWith('releases.')
    ? undefined
    : import('./resume-governed.js').then(({ readGovernedRuns }) => readGovernedRuns(projectRoot));
  let page: OrcaActiveWorkerPage | OrcaActiveWorkerFailure;
  try {
    page = await read(projectRoot);
  } catch {
    page = 'orca-unavailable';
  }
  const governed = await local;
  const roster =
    typeof page !== 'string'
      ? await projectWorkers(
          projectRoot,
          page,
          cursor,
          governed && (governed.reusable ? governed.digest : null),
        )
      : {
          coverage: 'unavailable',
          gaps: [page],
          workers: null,
          reconciliation: null,
          recheckCursor: null,
        };
  const evidence = { authority: 'evidence-only', source: 'orca', scope: 'local-active' };
  if (
    roster &&
    (cursor === undefined ||
      'section' in roster ||
      (cursor.startsWith('ack-retries.') && 'retriesAcknowledged' in roster))
  )
    return engineSuccess({
      ...evidence,
      ...roster,
      ...(governed && { governed: { summary: governed.summary, runs: governed.runs } }),
    });
  if (!roster || cursor !== roster.recheckCursor) {
    // @sync-invariant none:local-only A changed or unavailable observation cannot confirm an earlier roster.
    return engineError('E_CURSOR_STALE', 'Worker evidence changed or could not be rechecked.', {
      exitCode: 6,
      fix: 'Discard the saved list. Rerun cleo session board --workers or cleo_session_board with workers=true and no cursor.',
    });
  }
  return engineSuccess({ ...evidence, unchanged: true });
}
