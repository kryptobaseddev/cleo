/**
 * Passive local Orca dispatch evidence. No claims, restart decisions or mail reads.
 * @packageDocumentation
 */
import { hash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { OrcaActiveWorkerPage, OrcaWorkerReport } from '@cleocode/contracts/orca-execution.js';
import { readDeclaredProjectIdentity } from '@cleocode/paths';
import { engineError, engineSuccess } from '../engine-result.js';
import {
  isCurrentOrcaWorker,
  listWorkerRecords,
  type WorkerRecord,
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

/** Keep the manifest pointer, never worker prose, mail, or a report path. */
function lastReport(
  report: OrcaWorkerReport | undefined,
  row: Row,
  runtimeId: string,
  gaps: Set<string>,
) {
  if (!report) return null;
  const { event, manifestId, ingestedAt } = report;
  if (
    event.runtimeId !== runtimeId ||
    event.dispatchId !== row.dispatchId ||
    event.runId !== row.runId ||
    event.orcaTaskId !== row.taskId
  ) {
    gaps.add('report-mismatch');
    return null;
  }
  return { manifestId, ingestedAt, outcome: event.outcome };
}

async function projectWorkers(root: string, page: OrcaActiveWorkerPage) {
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
  const conflicts = new Map<string, string>();
  for (const record of records) {
    const a = record.execution;
    if (
      !projectId ||
      !a?.dispatchId ||
      !isCurrentOrcaWorker(record) ||
      a.launch.projectId !== projectId ||
      a.launch.projectRoot !== root
    )
      continue;
    const { dispatchId, launch } = a;
    if (current.has(dispatchId)) conflicts.set(dispatchId, 'ambiguous-binding');
    else if (
      launch.taskId !== record.taskId ||
      launch.workerSessionId !== record.sessionId ||
      launch.worktreePath !== record.worktree ||
      launch.harness !== record.provider ||
      launch.instanceId !== record.instanceId ||
      launch.agentId !== record.agentId
    )
      conflicts.set(dispatchId, 'spawn-mismatch');
    current.set(dispatchId, record);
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
  async function project(row: Row) {
    const { projection: p, dispatchId, runId, taskId: orcaTaskId } = row;
    if (p.host.kind !== 'local') {
      gaps.add('unexpected-host');
      return;
    }
    const path = workspacePath(p.workspace.id);
    const saved = current.get(dispatchId);
    const a = saved?.execution;
    const match =
      saved &&
      a &&
      !conflicts.has(dispatchId) &&
      a.context.runtimeId === _meta.runtimeId &&
      a.workspaceId === p.workspace.id &&
      a.runId === runId &&
      a.orcaTaskId === orcaTaskId &&
      (!path || path === saved.worktree);
    if (saved && !match && !conflicts.has(dispatchId)) conflicts.set(dispatchId, 'spawn-mismatch');
    if (!match && (p.workspace.kind !== 'folder_or_worktree' || !path)) {
      gaps.add('unknown-workspace');
      return;
    }
    // A known workspace with no task binding is still a fully observed
    // dispatch. Its binding and workspace both participate in the cursor.
    if (!match && path !== root && (!path || !(await linkedWorkspace(path)))) return;
    const conflict = conflicts.get(dispatchId);
    return {
      dispatchId,
      runId,
      orcaTaskId,
      bindingReason: match ? undefined : (conflict ?? recordGap ?? 'missing-spawn-record'),
      ...(match
        ? {
            binding: 'verified',
            taskId: saved.taskId,
            recordId: saved.recordId,
            harness: a.launch.harness,
            worktree: saved.worktree,
            lastReport: lastReport(saved.report, row, _meta.runtimeId, gaps),
          }
        : { binding: conflict === 'ambiguous-binding' ? 'ambiguous' : 'unbound' }),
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
    if (!row || counts.get(row.dispatchId) !== 1) {
      gaps.add('invalid-or-duplicate-dispatch');
      continue;
    }
    const item = await project(row);
    if (item) scoped.push({ worker: item, workspace: row.projection.workspace });
  }
  scoped.sort(({ worker: a }, { worker: b }) =>
    a.dispatchId < b.dispatchId ? -1 : a.dispatchId > b.dispatchId ? 1 : 0,
  );
  const workers = scoped.map(({ worker }) => worker);
  const unverifiable = new Set(conflicts.keys());
  for (const reason of conflicts.values()) gaps.add(reason);
  for (const worker of workers) {
    if (worker.liveness === 'unverifiable' || (recordGap && worker.binding !== 'verified'))
      unverifiable.add(worker.dispatchId);
  }
  const missing = [];
  for (const [dispatchId, record] of current) {
    if (record.resourceRelease || counts.has(dispatchId)) continue;
    const { execution, recordId, taskId } = record;
    if (execution?.context.runtimeId !== _meta.runtimeId) unverifiable.add(dispatchId);
    else missing.push({ dispatchId, runId: execution.runId, taskId, recordId });
  }
  // An incomplete inventory cannot prove absence.
  const reconciliation = {
    new: recordGap
      ? null
      : workers.flatMap((w) => (current.has(w.dispatchId) ? [] : [w.dispatchId])),
    missing: gaps.size ? null : missing,
    unverifiable: [...unverifiable].sort(),
  };
  // A new workspace can reuse an old path. Bind it without disclosing its ID.
  const snapshot = JSON.stringify([root, projectId, _meta.runtimeId, scoped, reconciliation]);
  return {
    coverage: gaps.size ? 'partial' : 'complete',
    gaps: [...gaps],
    workers,
    reconciliation,
    recheckCursor: gaps.size ? null : 'workers.' + hash('sha256', snapshot, 'base64url'),
  };
}

/**
 * Read the active local Orca roster for this project, optionally rechecking an
 * earlier complete read. Heartbeat times and unrelated workspaces do not replay it.
 * @internal
 * @task T15592
 */
export async function readResumeWorkers(
  projectRoot: string,
  read: (root: string) => Promise<OrcaActiveWorkerPage | null>,
  cursor?: string,
) {
  let page: OrcaActiveWorkerPage | null;
  try {
    page = await read(projectRoot);
  } catch {
    page = null;
  }
  const roster = page
    ? await projectWorkers(projectRoot, page)
    : {
        coverage: 'unavailable',
        gaps: ['orca-unavailable'],
        workers: null,
        reconciliation: null,
        recheckCursor: null,
      };
  const evidence = { authority: 'evidence-only', source: 'orca', scope: 'local-active' };
  if (cursor === undefined) return engineSuccess({ ...evidence, ...roster });
  if (cursor !== roster.recheckCursor) {
    // @sync-invariant none:local-only A changed or unavailable observation cannot confirm an earlier roster.
    return engineError('E_CURSOR_STALE', 'Worker evidence changed or could not be rechecked.', {
      exitCode: 6,
      fix: 'Discard the saved list. Rerun cleo session board --workers or cleo_session_board with workers=true and no cursor.',
    });
  }
  return engineSuccess({ ...evidence, unchanged: true });
}
