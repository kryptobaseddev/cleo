/**
 * Passive local Orca dispatch evidence. No claims, restart decisions or mail reads.
 * @packageDocumentation
 */
import { hash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { OrcaActiveWorkerPage } from '@cleocode/contracts/orca-execution.js';
import { readDeclaredProjectIdentity } from '@cleocode/paths';
import { engineError, engineSuccess } from '../engine-result.js';
import { isCurrentOrcaWorker, listWorkerRecords } from '../orchestrate/worker-records.js';

type Row = NonNullable<OrcaActiveWorkerPage['result']['workers'][number]>;

/** A path can scope an external dispatch, but cannot establish a CLEO task binding. */
function workspacePath(id: string) {
  if (isAbsolute(id)) return id;
  const delimiter = id.indexOf('::');
  if (delimiter < 1) return null;
  const path = id.slice(delimiter + 2);
  return isAbsolute(path) ? path : null;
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
  const records = await listWorkerRecords(root, (id) => gaps.add('unreadable-worker:' + id)).catch(
    () => {
      gaps.add('records-unavailable');
      return [];
    },
  );
  const current = records.filter(isCurrentOrcaWorker);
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
    const matches = current.filter((r) => {
      const a = r.execution;
      return (
        a &&
        projectId &&
        a.launch.projectId === projectId &&
        a.launch.projectRoot === root &&
        a.context.runtimeId === _meta.runtimeId &&
        a.workspaceId === p.workspace.id &&
        a.dispatchId === dispatchId &&
        a.runId === runId &&
        a.orcaTaskId === orcaTaskId &&
        a.launch.taskId === r.taskId &&
        a.launch.workerSessionId === r.sessionId &&
        a.launch.worktreePath === r.worktree &&
        (!path || path === r.worktree)
      );
    });
    const match = matches.length === 1 ? matches[0] : undefined;
    if (matches.length > 1) gaps.add('ambiguous-binding');
    if (!match && (p.workspace.kind !== 'folder_or_worktree' || !path)) {
      gaps.add('unknown-workspace');
      return;
    }
    // A known workspace with no task binding is still a fully observed
    // dispatch. Its binding and workspace both participate in the cursor.
    if (!match && path !== root && (!path || !(await linkedWorkspace(path)))) return;
    return {
      dispatchId,
      runId,
      orcaTaskId,
      ...(match
        ? { binding: 'verified', taskId: match.taskId, recordId: match.recordId }
        : { binding: matches.length ? 'ambiguous' : 'unbound' }),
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
  // A new workspace can reuse an old path. Bind it without disclosing its ID.
  const snapshot = JSON.stringify([root, projectId, _meta.runtimeId, scoped]);
  return {
    coverage: gaps.size ? 'partial' : 'complete',
    gaps: [...gaps],
    workers: scoped.map(({ worker }) => worker),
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
