/** Project-wide Git inventory for resume, independent of paged tasks (T14994). */
import type { DatabaseSync } from 'node:sqlite';
import type { ResumeGitBranch, ResumeGitState, ResumeMergeQueue } from '@cleocode/contracts';
import { runBoundedGit } from '../git/bounded-git.js';
import { runWithConcurrency } from '../lib/concurrency.js';
import { parsePorcelainV2Status } from '../nexus/git-state.js';
import { liveClaimSqlParts } from '../store/task-claim.js';
import { enumerateWorktrees } from '../worktree/list.js';
import {
  readSentinelIndex,
  taskIdFromBranch,
  taskIdFromWorktreeDir,
} from '../worktree/sentinel-index.js';

const LOCAL = 'refs/heads/';
const ORIGIN = 'refs/remotes/origin/';

/** Read local refs and worktrees under one deadline. Never fetch or refresh the index. */
export async function readResumeGit(
  root: string,
  db: DatabaseSync,
  now: string,
  warnings: string[],
): Promise<ResumeGitState> {
  const checkouts = enumerateWorktrees(root);
  const adopted = new Map(readSentinelIndex(root).map((entry) => [entry.path, entry.taskId]));
  const deadline = Date.now() + 2000;
  async function git(args: string[], cwd = root) {
    const result = await runBoundedGit(args, { cwd, deadline });
    if (result.code === 0 && !result.overflowed && !result.timedOut) return result.stdout;
    warnings.push(`git ${args[0]} unavailable in ${cwd}`);
    return null;
  }
  const namespaces = ['refs/heads', 'refs/remotes'];
  const raw = await git([
    'for-each-ref',
    '--format=%(refname) %(objectname) %(symref) %(upstream)',
    ...namespaces,
  ]);
  const heads = new Map<string, string>();
  const upstream = new Map<string, string>();
  let originHead: string | undefined;
  for (const line of raw?.split('\n') ?? []) {
    const [ref, sha, alias, tracking] = line.split(' ');
    if (!ref || !sha) continue;
    if (ref === ORIGIN + 'HEAD') originHead = alias;
    if (alias) continue;
    heads.set(ref, sha);
    if (tracking?.startsWith(ORIGIN)) upstream.set(ref, tracking);
  }
  const base = [
    originHead,
    ORIGIN + 'main',
    ORIGIN + 'master',
    LOCAL + 'main',
    LOCAL + 'master',
  ].find((ref): ref is string => !!ref && heads.has(ref));
  const defaultName = base?.slice(base.startsWith(LOCAL) ? LOCAL.length : ORIGIN.length);
  const branches: ResumeGitBranch[] = [];
  const checked = new Set<string>();
  function add(
    ref: string | null,
    branch: string | null,
    head: string | null,
    path: string | null,
  ) {
    const taskId =
      (path && adopted.get(path)) ??
      (branch && taskIdFromBranch(branch)) ??
      (path && taskIdFromWorktreeDir(path));
    const comparisonRef =
      !ref || ref.startsWith(LOCAL)
        ? ([ref ? upstream.get(ref) : undefined, branch ? ORIGIN + branch : undefined, base].find(
            (r) => r?.startsWith(ORIGIN) && heads.has(r),
          ) ?? null)
        : null;
    branches.push({
      ref,
      branch,
      head,
      worktreePath: path,
      taskId,
      ownerLive: false,
      dirtyFiles: null,
      comparisonRef,
      ahead: null,
      behind: null,
      prs: [],
    });
  }
  for (const tree of checkouts) {
    const branch = tree.branch === 'HEAD' ? null : tree.branch;
    const ref = branch && LOCAL + branch;
    if (ref) checked.add(ref);
    add(ref, branch, tree.head, tree.path);
  }
  for (const [ref, sha] of heads) {
    if (!checked.has(ref))
      add(ref, ref.replace(/^refs\/(?:heads|remotes\/[^/]+)\//, ''), sha, null);
  }
  const [before, after] = liveClaimSqlParts('t');
  const ids = new Set(branches.map((b) => b.taskId).filter(Boolean));
  const live = new Set(
    db
      .prepare(`SELECT t.id FROM tasks_tasks t JOIN tasks_sessions s ON s.id=t.claimed_by_session
    WHERE ${before}?${after} AND s.status='active' AND t.id IN (SELECT value FROM json_each(?))`)
      .all(now, JSON.stringify([...ids]))
      .map((row) => row.id),
  );

  // Exclude fresh branches pointing at main itself or its first-parent history (T14236).
  const [merged, line] = base
    ? await Promise.all([
        git(['for-each-ref', '--merged=' + base, '--format=%(refname)', ...namespaces]),
        git(['rev-list', '--first-parent', base]),
      ])
    : [null, null];
  const reachable = new Set(merged?.split('\n'));
  const mainline = new Set(line?.split('\n'));
  const anomalies: ResumeGitState['anomalies'] = [];
  const names = new Map<string, Set<string>>();
  const comparisons = new Map<string, Promise<string | null>>();
  await runWithConcurrency(branches, 6, async (row) => {
    const { taskId, head, worktreePath, comparisonRef } = row;
    row.ownerLive = !!taskId && live.has(taskId);
    if (worktreePath) {
      const rawStatus = await git(
        ['status', '--porcelain=v2', '-z', '--untracked-files=all'],
        worktreePath,
      );
      if (rawStatus !== null) {
        const status = parsePorcelainV2Status(rawStatus);
        row.dirtyFiles = status.dirtyCount + status.untrackedCount;
      }
    }
    if (comparisonRef && head) {
      const other = heads.get(comparisonRef);
      if (head === other) {
        row.ahead = 0;
        row.behind = 0;
      } else if (other) {
        const range = head + '...' + other;
        const counts =
          comparisons.get(range) ?? git(['rev-list', '--left-right', '--count', range]);
        comparisons.set(range, counts);
        const result = await counts;
        if (result) {
          const [ahead, behind] = result.trim().split(/\s+/).map(Number);
          row.ahead = ahead ?? null;
          row.behind = behind ?? null;
        }
      }
    }
  });
  for (const { taskId, branch, ref, head, worktreePath, dirtyFiles, ownerLive } of branches) {
    if (worktreePath && dirtyFiles && !ownerLive)
      anomalies.push({ kind: 'ownerless-dirty-worktree', path: worktreePath });
    if (!ref || !branch || branch === defaultName) continue;
    if (!taskId) anomalies.push({ kind: 'unbound-branch', ref });
    else {
      const set = names.get(taskId) ?? new Set<string>();
      set.add(branch);
      names.set(taskId, set);
    }
    if (line && head && reachable.has(ref) && !mainline.has(head))
      anomalies.push({ kind: 'merged-undeleted', ref });
  }
  for (const [taskId, set] of names) {
    if (set.size > 1) anomalies.push({ kind: 'multi-branch-task', taskId, branches: [...set] });
  }
  return { branches, anomalies };
}

/** Join by source branch even when the local checkout is ahead of the reviewed head. */
export function attachResumePrs(state: ResumeGitState, queue: ResumeMergeQueue): void {
  for (const { headRef, number, headSha, review, closes } of queue.prs) {
    if (!headRef) continue;
    const rows = state.branches.filter(
      (row) => row.ref === LOCAL + headRef || row.ref === ORIGIN + headRef,
    );
    for (const row of rows) row.prs.push({ number, headSha, review });
    const taskId = rows.find((row) => row.taskId)?.taskId;
    if (taskId && closes?.length && !closes.includes(taskId))
      state.anomalies.push({ kind: 'closes-mismatch', pr: number, taskId, closes });
  }
}
