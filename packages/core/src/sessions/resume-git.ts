/** Project-wide Git inventory for resume, independent of paged tasks (T14994). */
import type { DatabaseSync } from 'node:sqlite';
import type {
  ResumeBranch,
  ResumeGitBranch,
  ResumeGitState,
  ResumeMergeQueue,
} from '@cleocode/contracts';
import { parseWorktreePorcelain, WORKTREE_LIST_ARGS } from '@cleocode/worktree/worktree-locate.js';
import { runBoundedGit } from '../git/bounded-git.js';
import { runWithConcurrency } from '../lib/concurrency.js';
import { parsePorcelainV2Status } from '../nexus/git-state.js';
import { liveClaimSqlParts } from '../store/task-claim.js';
import { PROTECTED_BRANCHES } from '../worktree/publish.js';
import {
  readSentinelIndex,
  taskIdFromBranch,
  taskIdFromWorktreeDir,
  worktreeRecordReader,
} from '../worktree/sentinel-index.js';

const LOCAL = 'refs/heads/';
const ORIGIN = 'refs/remotes/origin/';

/** Checkouts first, then other refs. Include the path for multiple checkouts of one ref. */
function key(row: ResumeGitBranch): string {
  return row.worktreePath ? '0' + row.worktreePath : '1' + row.ref;
}

/** Resolve task branches independently of ref history, status and divergence probes. */
export async function readResumeCheckouts(root: string) {
  const result = await runBoundedGit(WORKTREE_LIST_ARGS, {
    cwd: root,
    deadline: Date.now() + 2000,
  });
  if (result.code !== 0 || result.overflowed || result.timedOut)
    // @sync-invariant none:local-only an unavailable checkout list cannot change a claim
    throw new Error('git worktree list unavailable');
  const adopted = new Map(readSentinelIndex(root).map((entry) => [entry.path, entry.taskId]));
  const byTask = new Map<string, ResumeBranch>();
  const checkouts = parseWorktreePorcelain(result.stdout)
    .filter((tree) => !tree.bare)
    .map(({ path, branch, head }) => {
      const taskId =
        adopted.get(path) ?? (branch && taskIdFromBranch(branch)) ?? taskIdFromWorktreeDir(path);
      if (taskId && branch) byTask.set(taskId, { branch, head: head ?? null, worktreePath: path });
      return { path, branch, head: head ?? null, taskId };
    });
  return { checkouts, byTask };
}

const REF_NAMESPACES = ['refs/heads', 'refs/remotes'] as const;

/** Read local and remote branch refs independently so callers can overlap it with store queries. */
export async function readResumeRefs(root: string): Promise<string | null> {
  const result = await runBoundedGit(
    ['for-each-ref', '--format=%(refname) %(objectname) %(symref) %(upstream)', ...REF_NAMESPACES],
    { cwd: root, deadline: Date.now() + 2000 },
  );
  return result.code === 0 && !result.overflowed && !result.timedOut ? result.stdout : null;
}

/**
 * Parse the local tips and configured remote upstreams, including upstreams that disappeared.
 *
 * @remarks
 * Upstream names are retained even when no tip exists so callers can detect a deleted ref.
 *
 * @param raw - Output of readResumeRefs, or null on probe failure.
 * @returns Ref tips, configured upstream names and the symbolic origin HEAD.
 * @example
 * ```ts
 * parseResumeRefs('refs/heads/topic abc  refs/remotes/origin/topic').upstream.get('refs/heads/topic');
 * ```
 */
export function parseResumeRefs(raw: string | null) {
  const heads = new Map<string, string>();
  const upstream = new Map<string, string>();
  let originHead: string | undefined;
  for (const line of raw?.split('\n') ?? []) {
    const [ref, sha, alias, tracking] = line.split(' ');
    if (!ref || !sha) continue;
    if (ref === ORIGIN + 'HEAD') originHead = alias;
    if (alias) continue;
    heads.set(ref, sha);
    if (tracking?.startsWith('refs/remotes/')) upstream.set(ref, tracking);
  }
  return { heads, upstream, originHead };
}

/** Read the full ref index but probe only the requested page, with a fresh deadline per call. */
export async function readResumeGit(
  root: string,
  db: DatabaseSync,
  now: string,
  warnings: string[],
  limit: number,
  afterKey: string,
  checkoutRead = readResumeCheckouts(root),
  refsRead?: Promise<string | null>,
  deferProbes = false,
) {
  async function git(args: string[], cwd = root) {
    const result = await runBoundedGit(args, { cwd, deadline: Date.now() + 2000 });
    if (result.code === 0 && !result.overflowed && !result.timedOut) return result.stdout;
    return null;
  }
  const namespaces = [...REF_NAMESPACES];
  const [{ checkouts, byTask }, raw] = await Promise.all([
    checkoutRead,
    refsRead ??
      git([
        'for-each-ref',
        '--format=%(refname) %(objectname) %(symref) %(upstream)',
        ...namespaces,
      ]),
  ]);
  const { heads, upstream, originHead } = parseResumeRefs(raw);
  const base = [
    originHead,
    ORIGIN + 'main',
    ORIGIN + 'master',
    LOCAL + 'main',
    LOCAL + 'master',
  ].find((ref): ref is string => !!ref && heads.has(ref));
  const defaultName = base?.slice(base.startsWith(LOCAL) ? LOCAL.length : ORIGIN.length);
  const originBase = base?.startsWith(ORIGIN) ? base : null;
  const all: ResumeGitBranch[] = [];
  const checked = new Set<string>();
  function add(
    ref: string | null,
    branch: string | null,
    head: string | null,
    path: string | null,
    taskId = branch && taskIdFromBranch(branch),
  ) {
    const local = !ref || ref.startsWith(LOCAL);
    const origin = branch && heads.has(ORIGIN + branch) ? ORIGIN + branch : null;
    const tracking = ref && upstream.get(ref);
    const paired = tracking && heads.has(tracking) ? tracking : origin;
    if (local && paired) checked.add(paired);
    const comparison = paired?.startsWith(ORIGIN) ? paired : (origin ?? originBase);
    all.push({
      upstream: local ? paired : null,
      unassessed: [],
      ref,
      branch,
      head,
      worktreePath: path,
      taskId,
      ownerLive: false,
      dirtyFiles: null,
      comparisonRef: local ? comparison : null,
      ahead: null,
      behind: null,
      prs: [],
    });
  }
  for (const tree of checkouts) {
    const ref = tree.branch && LOCAL + tree.branch;
    if (ref) checked.add(ref);
    add(ref, tree.branch, tree.head, tree.path, tree.taskId);
  }
  for (const [ref, sha] of heads) {
    if (!checked.has(ref))
      add(ref, ref.replace(/^refs\/(?:heads|remotes\/[^/]+)\//, ''), sha, null);
  }
  all.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  const names = new Map<string, Set<string>>();
  for (const { branch, taskId } of all) {
    if (!taskId || !branch) continue;
    const set = names.get(taskId) ?? new Set<string>();
    set.add(branch);
    names.set(taskId, set);
  }
  const remaining = all.filter((row) => key(row) > afterKey);
  const branches = remaining.slice(0, limit);
  const [before, after] = liveClaimSqlParts('t');
  const ids = new Set(branches.map((b) => b.taskId).filter(Boolean));
  const live = new Set(
    db
      .prepare(`SELECT t.id FROM tasks_tasks t JOIN tasks_sessions s ON s.id=t.claimed_by_session
    WHERE ${before}?${after} AND s.status='active' AND t.id IN (SELECT value FROM json_each(?))`)
      .all(now, JSON.stringify([...ids]))
      .map((row) => row.id),
  );

  function page(
    rows: ResumeGitBranch[],
    pageLimit: number,
    anomalies: ResumeGitState['anomalies'],
  ): ResumeGitState {
    const last = rows.at(-1);
    const truncated = remaining.length > rows.length;
    // A failed ref inventory leaves rows unknown, so it counts as unassessed even with no rows.
    const unassessed = rows.filter((row) => row.unassessed.length).length + (raw === null ? 1 : 0);
    const reasons = [...new Set(rows.flatMap((row) => row.unassessed))];
    if (raw === null && !reasons.includes('ref inventory unavailable'))
      reasons.unshift('ref inventory unavailable');
    return {
      branches: rows,
      anomalies,
      coverage: {
        total: all.length,
        returned: rows.length,
        limit: pageLimit,
        truncated,
        nextCursor: truncated && last ? Buffer.from(key(last)).toString('base64url') : null,
        assessed: rows.filter((row) => !row.unassessed.length).length,
        unassessed,
        reasons,
      },
    };
  }

  // T15294: history and ref failures affect the entire inventory, but a
  // comparison (even a shared rev-list) and a status probe belong to rows.
  let refsFailed = raw === null;
  let historyFailed = false;
  const comparisonFailures = new Set<ResumeGitBranch>();
  let priorWarning: string | undefined;
  function refreshWarnings(state: ResumeGitState) {
    const failures: string[] = [];
    if (refsFailed) failures.push('for-each-ref');
    if (historyFailed || state.branches.some((row) => comparisonFailures.has(row)))
      failures.push('rev-list');
    const paths = new Set(
      state.branches
        .filter((row) => row.unassessed.includes('worktree status unavailable'))
        .map((row) => row.worktreePath),
    );
    if (paths.size)
      failures.push(
        paths.size === 1 && paths.has(root)
          ? 'status'
          : `status (${paths.size} ${paths.size === 1 ? 'checkout' : 'checkouts'})`,
      );
    const next = failures.length ? `git probes unavailable: ${failures.join(', ')}` : undefined;
    if (priorWarning === next) return;
    const index = priorWarning ? warnings.indexOf(priorWarning) : -1;
    if (index >= 0) warnings.splice(index, 1, ...(next ? [next] : []));
    else if (next && !warnings.includes(next)) warnings.push(next);
    priorWarning = next;
  }

  // T15293: fit against the ordered refs before starting per-checkout processes.
  // Give the preview its own rows because PR joins mutate the branch records.
  if (deferProbes) {
    const preview = branches.map((row) => ({ ...row, prs: [], unassessed: ['pending'] }));
    return { git: page(preview, limit, []), byTask, assess, refreshWarnings };
  }
  return { git: await assess(limit), byTask, refreshWarnings };

  async function assess(pageLimit: number) {
    const branches = remaining.slice(0, pageLimit);
    // Exclude fresh branches pointing at main itself or its first-parent history (T14236).
    const history = base
      ? Promise.all([
          git(['for-each-ref', '--merged=' + base, '--format=%(refname)', ...namespaces]),
          git(['rev-list', '--first-parent', base]),
        ])
      : Promise.resolve([null, null]);
    const anomalies: ResumeGitState['anomalies'] = [];
    const explain = worktreeRecordReader(root);
    const comparisons = new Map<string, Promise<string | null>>();
    await runWithConcurrency(branches, 12, async (row) => {
      const { taskId, head, worktreePath, comparisonRef } = row;
      if (raw === null) row.unassessed.push('ref inventory unavailable');
      row.ownerLive = !!taskId && live.has(taskId);
      if (worktreePath) {
        const rawStatus = await git(
          ['status', '--porcelain=v2', '-z', '--untracked-files=all'],
          worktreePath,
        );
        if (rawStatus !== null) {
          const status = parsePorcelainV2Status(rawStatus);
          row.dirtyFiles = status.dirtyCount + status.untrackedCount;
        } else row.unassessed.push('worktree status unavailable');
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
          if (result === null) comparisonFailures.add(row);
          if (result) {
            const [ahead, behind] = result.trim().split(/\s+/).map(Number);
            row.ahead = ahead ?? null;
            row.behind = behind ?? null;
          }
        }
      }
      if ((!row.ref || row.ref.startsWith(LOCAL)) && (row.ahead === null || row.behind === null))
        row.unassessed.push(comparisonRef ? 'divergence unavailable' : 'no origin comparison ref');
    });
    const [merged, line] = await history;
    refsFailed ||= !!base && merged === null;
    historyFailed = !!base && line === null;
    const reachable = new Set(merged?.split('\n'));
    const mainline = new Set(line?.split('\n'));
    for (const {
      taskId,
      branch,
      ref,
      head,
      worktreePath,
      dirtyFiles,
      ownerLive,
      unassessed,
    } of branches) {
      if (ref && (line === null || merged === null))
        unassessed.push('merge base or history unavailable');
      if (worktreePath && dirtyFiles && !ownerLive)
        anomalies.push({ kind: 'ownerless-dirty-worktree', path: worktreePath });
      // T16296: git lists the primary checkout first; it needs no maker.
      if (
        worktreePath &&
        worktreePath !== checkouts[0]?.path &&
        explain(worktreePath, taskId).unexplained
      )
        anomalies.push({ kind: 'unexplained-worktree', path: worktreePath });
      if (!ref || !branch || branch === defaultName) continue;
      if (!taskId && !PROTECTED_BRANCHES.has(branch) && !branch.startsWith('release/'))
        anomalies.push({ kind: 'unbound-branch', ref });
      const set = taskId && names.get(taskId);
      if (taskId && set && set.size > 1 && set.values().next().value === branch) {
        anomalies.push({ kind: 'multi-branch-task', taskId, branches: [...set] });
        names.delete(taskId);
      }
      if (line && head && reachable.has(ref) && !mainline.has(head))
        anomalies.push({ kind: 'merged-undeleted', ref });
    }
    const assessed = page(branches, pageLimit, anomalies);
    refreshWarnings(assessed);
    return assessed;
  }
}

/**
 * The Git page when the inventory could not be read at all: no rows, and the
 * coverage says so instead of reading as zero rows fully assessed (T14994).
 */
export function unassessedResumeGit(limit: number, reason: string): ResumeGitState {
  return {
    branches: [],
    anomalies: [],
    coverage: {
      total: 0,
      returned: 0,
      limit,
      truncated: false,
      nextCursor: null,
      assessed: 0,
      unassessed: 1,
      reasons: [reason],
    },
  };
}

/**
 * Serve a smaller prefix of an already assessed Git page without probing Git again.
 * Keep inventory failures distinct from missing row assessments and retain the
 * keyset cursor so the omitted branches remain reachable.
 */
export function resizeResumeGitPage(state: ResumeGitState, limit: number): ResumeGitState {
  const branches = state.branches.slice(0, limit);
  const last = branches.at(-1);
  const truncated = state.coverage.truncated || branches.length < state.branches.length;
  const refs = new Set(branches.map((row) => row.ref));
  const paths = new Set(branches.map((row) => row.worktreePath));
  const tasks = new Set(branches.map((row) => row.taskId));
  const inventoryFailures = Math.max(
    0,
    state.coverage.unassessed - state.branches.filter((row) => row.unassessed.length).length,
  );
  return {
    branches,
    anomalies: state.anomalies.filter((anomaly) => {
      if ('ref' in anomaly) return refs.has(anomaly.ref);
      if ('path' in anomaly) return paths.has(anomaly.path);
      if (anomaly.kind === 'multi-branch-task') return tasks.has(anomaly.taskId);
      return branches.some(
        (row) => row.taskId === anomaly.taskId && row.prs.some((pr) => pr.number === anomaly.pr),
      );
    }),
    coverage: {
      ...state.coverage,
      returned: branches.length,
      limit,
      truncated,
      nextCursor: truncated && last ? Buffer.from(key(last)).toString('base64url') : null,
      assessed: branches.filter((row) => !row.unassessed.length).length,
      unassessed: branches.filter((row) => row.unassessed.length).length + inventoryFailures,
      reasons:
        inventoryFailures && !state.branches.length
          ? state.coverage.reasons
          : [...new Set(branches.flatMap((row) => row.unassessed))],
    },
  };
}

/** Join by source branch even when the local checkout is ahead of the reviewed head. */
export function attachResumePrs(state: ResumeGitState, queue: ResumeMergeQueue): void {
  for (const { headRef, number, headSha, review, closes } of queue.prs) {
    if (!headRef) continue;
    const rows = state.branches.filter(
      (row) =>
        row.ref === LOCAL + headRef ||
        row.ref === ORIGIN + headRef ||
        row.upstream === ORIGIN + headRef,
    );
    for (const row of rows) row.prs.push({ number, headSha, review });
    const taskId = rows.find((row) => row.taskId)?.taskId;
    if (taskId && closes?.length && !closes.includes(taskId))
      state.anomalies.push({ kind: 'closes-mismatch', pr: number, taskId, closes });
  }
}
