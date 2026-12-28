/**
 * Clean up what merged work left behind (T14142, owner decision D11212):
 * canonical task worktrees, `task/*` branches (local and on `origin`), and
 * repository copies nested inside worktrees.
 *
 * Every item is proven redundant on its own before anything is deleted, and
 * any doubt keeps it:
 *
 * - **merged**: the item's commits are ancestors of `origin/<default>`, read
 *   after a fresh fetch (a failed fetch deletes nothing on `origin`);
 * - **in scope**: its task is stored done or cancelled and, when the caller
 *   names tasks (a merged PR's closed tasks, a release's tasks), is one of
 *   them; an open task (a `Refs:` PR, more to come) never is. Nested copies
 *   are only looked for inside an in-scope task's worktree;
 * - **clean**: `git status --porcelain -uall` is empty (an error keeps it);
 * - **not in use**: not git-locked, no CLEO task lock record, no other
 *   checkout linking into it and no evidence living only there
 *   (`guardWorktreeDisposal`, the guard every disposal path shares).
 *
 * Nothing new deletes: worktrees go through the worktree package's
 * `disposeWorktree` engine (T13924), nested copies through its `removeDir`,
 * branches through git.
 * A dry run (the default) reports the same items without touching them.
 *
 * @task T14142
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import type {
  DataAccessor,
  MergedCleanupItem,
  MergedCleanupOpts,
  MergedCleanupResult,
  WorktreeDependentsScan,
} from '@cleocode/contracts';
import {
  boundedExecOptions,
  computeProjectHash,
  resolveWorktreeRootsForHash,
} from '@cleocode/paths';
import {
  disposeWorktree,
  napiRemoveDir,
  newCompareBudget,
  pruneWorktreeRegistry,
  readWorktreeTaskLock,
  unprovenContent,
  worktreeRemovalHeld,
} from '@cleocode/worktree';
import { discoveryEnv } from '../git/work-tree.js';
import { appendWorktreeAuditEntry, resolveWorktreeAuditActor } from './audit.js';
import { ingestedWorkerReports, worktreeInUseProbe } from './in-use-probe.js';
import { enumerateWorktrees } from './list.js';
import { loadTaskEvidence } from './prune.js';

/** `task/T123` or `task/T123-slug`: the task id a branch belongs to. */
const TASK_BRANCH = /^task\/(T\d+)(?:[-/]|$)/;

/** How deep below a worktree's root nested copies are looked for. */
const MAX_NEST_DEPTH = 4;

/** Branches deleted on `origin` per push. */
const REMOTE_DELETE_BATCH = 50;

/** Run git in `cwd`; stdout trimmed, or `null` on any failure. */
function git(cwd: string, args: string[]): string | null {
  try {
    return execFileSync(
      'git',
      ['-C', cwd, ...args],
      boundedExecOptions({
        // T14189: `-C` does not override an inherited GIT_DIR / GIT_INDEX_FILE.
        env: discoveryEnv(),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 120_000,
        maxBuffer: 64 * 1024 * 1024,
      }),
    ).trim();
  } catch {
    return null;
  }
}

/**
 * The cleanup's git runner, for tests: `git -C <cwd>` that acts on `cwd`'s
 * repository even when the caller inherited a git hook's `GIT_DIR` (T14189).
 *
 * @internal Exported for tests only.
 */
export const cleanupGit = git;

function lines(out: string | null): string[] {
  return (out ?? '').split('\n').filter((l) => l.length > 0);
}

/**
 * Bytes a directory tree occupies on disk, without following symlinks.
 *
 * @param path - Directory to measure.
 * @returns Allocated bytes (`blocks * 512`, else the size); 0 when unreadable.
 * @task T14142
 */
export function diskBytes(path: string): number {
  let total = 0;
  const stack = [path];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    try {
      const st = lstatSync(current);
      total += st.blocks > 0 ? st.blocks * 512 : st.size;
      if (st.isDirectory()) {
        for (const name of readdirSync(current)) stack.push(join(current, name));
      }
    } catch {
      // vanished or unreadable: counts as nothing
    }
  }
  return total;
}

/** The task id of a `task/*` branch, or `null`. */
function branchTaskId(branch: string): string | null {
  return TASK_BRANCH.exec(branch)?.[1] ?? null;
}

/**
 * Build the in-scope test: a task stored done or cancelled and, when the
 * caller names tasks, one of them. A task still open (a `Refs:` PR's, more PRs
 * to come) is never in scope; an unreadable store puts nothing in scope.
 */
async function scopeFor(
  projectRoot: string,
  taskIds: readonly string[] | undefined,
): Promise<(taskId: string) => Promise<boolean>> {
  const named = taskIds === undefined ? null : new Set(taskIds);
  const statuses = new Map<string, boolean>();
  let accessor: DataAccessor | null = null;
  try {
    const { getTaskAccessor } = await import('../store/data-accessor.js');
    accessor = await getTaskAccessor(projectRoot);
  } catch {
    accessor = null;
  }
  return async (id) => {
    if (accessor === null || (named !== null && !named.has(id))) return false;
    const cached = statuses.get(id);
    if (cached !== undefined) return cached;
    let terminal = false;
    try {
      const task = await accessor.loadSingleTask(id);
      terminal = task?.status === 'done' || task?.status === 'cancelled';
    } catch {
      terminal = false;
    }
    statuses.set(id, terminal);
    return terminal;
  };
}

/**
 * Whether `target` is a real directory (not a symlink) strictly inside
 * `root` once both are resolved: the precondition of every removal here.
 */
function insideRoot(target: string, root: string): boolean {
  try {
    if (!lstatSync(target).isDirectory()) return false;
    const rel = relative(realpathSync(root), realpathSync(target));
    return rel !== '' && !rel.startsWith(`..${sep}`) && rel !== '..' && !rel.startsWith(sep);
  } catch {
    return false;
  }
}

/**
 * Every commit a nested copy holds that must be on the project's `origin`
 * before it may go: every ref (branches, tags, notes, stash, and every
 * remote-tracking ref, its own `origin`'s included) and every reflog entry of
 * every ref (`log -g --all`). `null` when unreadable.
 */
function nestedTips(nested: string): string[] | null {
  const refs = git(nested, ['for-each-ref', '--format=%(objectname)']);
  const reflogs = git(nested, ['log', '-g', '--all', '--format=%H']);
  const head = git(nested, ['rev-parse', 'HEAD']);
  if (refs === null || reflogs === null || head === null) return null;
  return [head, ...lines(refs), ...lines(reflogs)];
}

/** Directories holding a `.git` below `root` (not `root` itself), depth-bounded. */
function findNestedRepos(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > MAX_NEST_DEPTH) return;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (name === 'node_modules' || name === '.git') continue;
      const child = join(dir, name);
      try {
        if (!lstatSync(child).isDirectory()) continue;
      } catch {
        continue;
      }
      if (existsSync(join(child, '.git'))) {
        found.push(child);
        continue; // a copy's own contents are the copy
      }
      walk(child, depth + 1);
    }
  };
  walk(root, 1);
  return found;
}

/**
 * Remove the canonical worktrees, `task/*` branches and nested repository
 * copies that merged work left behind, each only with proof it is redundant.
 *
 * @param opts - Project, scope, dry run (default) and whether to touch `origin`.
 * @param deps - `openPrHeads`: head branches of open pull requests, or `null`
 *   when unknown (default: one `gh pr list`); `afterProof`: a test seam
 *   between the proofs and the deletes.
 * @returns Every item considered, removed or kept with its reason, and the bytes reclaimed.
 * @task T14142
 */
export async function cleanupMergedWork(
  opts: MergedCleanupOpts,
  deps: {
    /** One merge sweep's read-only lifecycle preview. Never used for a removal. */
    mergePreview?: WorktreeDependentsScan;
    /** A merge sweep applies cleanup only for the tasks on its lifecycle receipts. */
    mergeApply?: boolean;
    openPrHeads?: (projectRoot: string) => Set<string> | null;
    /** Called after every branch is proven and before any is deleted (tests move a tip here). */
    afterProof?: () => void;
    /** Called just before a worktree or copy's final re-check (tests write into it here). */
    beforeRemove?: (path: string) => void;
  } = {},
): Promise<MergedCleanupResult> {
  const root = opts.projectRoot;
  const dryRun = opts.dryRun !== false;
  // Limit discovery for merge receipts. Keep the full registry for branch and
  // dependency checks. Standalone cleanup still reports unrelated kept copies.
  const preview = dryRun ? deps.mergePreview : undefined;
  const namedSweep = dryRun ? preview !== undefined : deps.mergeApply;
  const sweepIds = namedSweep && opts.taskIds !== undefined ? new Set(opts.taskIds) : null;
  const remote = opts.remote !== false;
  const defaultBranch = (
    git(root, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']) ?? 'origin/main'
  ).replace(/^origin\//, '');
  const base = `origin/${defaultBranch}`;
  const result: MergedCleanupResult = {
    dryRun,
    base,
    worktrees: [],
    localBranches: [],
    remoteBranches: [],
    nestedCopies: [],
    bytesReclaimed: 0,
  };
  // T16296: a held project keeps its branches and copies too; a dry run still lists them.
  const held = dryRun ? null : worktreeRemovalHeld(root);
  if (held !== null) return { ...result, skippedReason: held };
  // Every proof below reads origin as fetched now; without that, nothing is deleted.
  if (git(root, ['fetch', '-q', '--prune', 'origin']) === null) {
    return { ...result, skippedReason: 'git fetch origin failed: nothing can be proven merged' };
  }
  if (git(root, ['rev-parse', '--verify', '-q', base]) === null) {
    return { ...result, skippedReason: `${base} does not exist` };
  }
  const merged = (sha: string): boolean =>
    git(root, ['merge-base', '--is-ancestor', sha, base]) !== null;
  const inScope = await scopeFor(root, opts.taskIds);
  const projectHash = computeProjectHash(root);
  // T14803: worktrees in the ~/Worktrees.noindex root and in the legacy root.
  const worktreeRoots = resolveWorktreeRootsForHash(projectHash);
  const actor = resolveWorktreeAuditActor();
  // One comparison budget for the run's nested copies (T14146); a repository
  // copy never drops `node_modules` or build output.
  const budget = newCompareBudget();
  const copyContent = (path: string) =>
    unprovenContent(path, root, { budget, exemptNodeModules: false });
  const keep = (list: MergedCleanupItem[], target: string, taskId: string | null, reason: string) =>
    list.push({ target, taskId, removed: false, reason, bytes: 0 });

  // Read before any worktree removal: removing a worktree also drops its branch.
  let localRefs = lines(
    git(root, ['for-each-ref', '--format=%(refname:short)%09%(objectname)', 'refs/heads/task']),
  );

  // ── Canonical task worktrees ──────────────────────────────────────────────
  let registered: ReturnType<typeof enumerateWorktrees> = [];
  try {
    registered = enumerateWorktrees(root);
  } catch {
    registered = [];
  }
  const removedPaths = new Set<string>();
  // T14688: a worker's temp/ report counts as redundant only once CLEO holds it.
  const canonicalTaskWorktrees = registered.filter((wt) => {
    const id = basename(wt.path);
    return (
      (sweepIds === null || sweepIds.has(id)) &&
      worktreeRoots.includes(dirname(wt.path)) &&
      /^T\d+$/.test(id)
    );
  });
  const reports = await ingestedWorkerReports(
    root,
    canonicalTaskWorktrees.map((wt) => wt.path),
  );
  for (const wt of canonicalTaskWorktrees) {
    const taskId = basename(wt.path);
    if (!(await inScope(taskId))) continue;
    if (wt.locked) {
      keep(result.worktrees, wt.path, taskId, 'git-locked');
      continue;
    }
    if (readWorktreeTaskLock(projectHash, taskId) !== null) {
      keep(result.worktrees, wt.path, taskId, 'task lock held');
      continue;
    }
    // T14803: rescue unsaved work first; afterwards every commit is on a
    // remote, so a squash-merged or rescued worktree counts as merged.
    let onRemote = false;
    if (opts.rescue === true && worktreeRoots.some((r) => insideRoot(wt.path, r))) {
      try {
        // Lazy: the rescue path is only needed when a sweep runs with rescue on, and a
        // static import would add modules to every CLI command that loads this file.
        const { rescueUnsavedWork } = await import('./rescue.js');
        const rescue = rescueUnsavedWork({
          worktreePath: wt.path,
          taskId,
          lane: opts.lane ?? basename(root),
          dryRun,
        });
        if (rescue.status === 'would-rescue') {
          keep(result.worktrees, wt.path, taskId, 'would rescue to ' + rescue.branch + ' first');
          continue;
        }
        if (rescue.branch)
          result.rescued = [
            ...(result.rescued ?? []),
            {
              taskId,
              worktreePath: wt.path,
              branch: rescue.branch,
              ...(rescue.hookNote ? { note: rescue.hookNote } : {}),
            },
          ];
        onRemote = true;
      } catch (err) {
        keep(
          result.worktrees,
          wt.path,
          taskId,
          ((err as { code?: unknown } | null)?.code === 'E_RESCUE_UNTRACKED'
            ? 'kept, untracked files: '
            : 'rescue failed, kept: ') + (err instanceof Error ? err.message : String(err)),
        );
        continue;
      }
    }
    const tip = git(wt.path, ['rev-parse', 'HEAD']);
    if (tip === null || (!merged(tip) && !onRemote)) {
      keep(result.worktrees, wt.path, taskId, `unmerged: not in ${base}`);
      continue;
    }
    if (!worktreeRoots.some((root) => insideRoot(wt.path, root))) {
      keep(result.worktrees, wt.path, taskId, 'not a real directory inside the worktree root');
      continue;
    }
    // T13924: the one disposal engine proves it (guard, in use, content, commits).
    const evidence = await loadTaskEvidence(root, taskId);
    const dispose = (probe: boolean) =>
      disposeWorktree({
        worktreePath: wt.path,
        gitRoot: root,
        projectRoot: root,
        taskId,
        reason: 'merged-cleanup',
        evidence,
        // A merged, clean worktree may drop rebuildable output.
        exemptRegenerable: true,
        ingestedReportDigests: reports(wt.path),
        dependentsScan: preview,
        inUse: worktreeInUseProbe(readWorktreeTaskLock, root, taskId),
        dryRun,
        probe,
      });
    const plan = dispose(true);
    if (plan.keptReason !== undefined) {
      keep(result.worktrees, wt.path, taskId, plan.unpreserved ?? plan.keptReason);
      continue;
    }
    if (findNestedRepos(wt.path).length > 0) {
      keep(result.worktrees, wt.path, taskId, 'holds a nested repository or worktree');
      continue;
    }
    const bytes = diskBytes(wt.path);
    if (!dryRun) {
      // Re-prove right before removing: anything written since the first check keeps it.
      deps.beforeRemove?.(wt.path);
      if (findNestedRepos(wt.path).length > 0) {
        keep(
          result.worktrees,
          wt.path,
          taskId,
          'changed during cleanup: holds a nested repository or worktree',
        );
        continue;
      }
      // The engine re-proves and removes; the branch is deleted below, leased to the sha proven merged.
      const disposal = dispose(false);
      if (disposal.failed === undefined && !disposal.removed) {
        keep(
          result.worktrees,
          wt.path,
          taskId,
          `changed during cleanup: ${disposal.unpreserved ?? disposal.keptReason ?? 'kept'}`,
        );
        continue;
      }
      appendWorktreeAuditEntry(root, {
        actor,
        action: 'prune',
        target: wt.path,
        branch: wt.branch,
        taskId,
        reason: 'merged-cleanup',
        success: disposal.removed,
        ...(disposal.failed !== undefined ? { error: disposal.failed } : {}),
      });
      if (!disposal.removed) {
        keep(result.worktrees, wt.path, taskId, disposal.failed ?? 'removal failed');
        continue;
      }
    }
    removedPaths.add(wt.path);
    result.worktrees.push({
      target: wt.path,
      taskId,
      removed: true,
      reason: `clean and merged into ${base}`,
      bytes,
    });
    result.bytesReclaimed += bytes;
  }

  // T14803: a rescue commit moved its branch; prove the branch at its new tip.
  if (result.rescued && result.rescued.length > 0) {
    localRefs = localRefs.map((line) => {
      const [branch = ''] = line.split('\t');
      const tip = git(root, ['rev-parse', '--verify', '-q', 'refs/heads/' + branch]);
      return tip ? branch + '\t' + tip.trim() : line;
    });
  }

  // ── Local task branches (a removed worktree, dry run included, frees its branch) ──
  const checkedOut = new Set(
    registered.filter((w) => !removedPaths.has(w.path)).map((w) => w.branch),
  );
  const localProven: MergedCleanupItem[] = [];
  for (const line of localRefs) {
    const [branch = '', sha = ''] = line.split('\t');
    const taskId = branchTaskId(branch);
    if (taskId === null || !(await inScope(taskId))) continue;
    if (checkedOut.has(branch)) {
      keep(result.localBranches, branch, taskId, 'checked out in a worktree');
      continue;
    }
    // T14803: with rescue on, a branch whose commits are all on a remote
    // (squash-merged, or rescued) is safe to delete locally.
    const pushed =
      opts.rescue === true &&
      git(root, ['rev-list', '--count', sha, '--not', '--remotes'])?.trim() === '0';
    if (!merged(sha) && !pushed) {
      keep(result.localBranches, branch, taskId, `unmerged: not in ${base}`);
      continue;
    }
    localProven.push({
      target: branch,
      taskId,
      sha,
      removed: true,
      reason: `merged into ${base}`,
      bytes: 0,
    });
  }

  // ── Remote task branches ──────────────────────────────────────────────────
  const remoteProven: MergedCleanupItem[] = [];
  if (remote) {
    const openHeads = (deps.openPrHeads ?? openPrHeads)(root);
    const remoteRefs = lines(
      git(root, [
        'for-each-ref',
        '--format=%(refname:short)%09%(objectname)',
        'refs/remotes/origin/task',
      ]),
    );
    const doomed: MergedCleanupItem[] = [];
    for (const line of remoteRefs) {
      const [ref = '', sha = ''] = line.split('\t');
      const branch = ref.replace(/^origin\//, '');
      const taskId = branchTaskId(branch);
      if (taskId === null || !(await inScope(taskId))) continue;
      if (openHeads === null) {
        keep(result.remoteBranches, branch, taskId, 'open pull requests could not be read');
      } else if (openHeads.has(branch)) {
        keep(result.remoteBranches, branch, taskId, 'head of an open pull request');
      } else if (!merged(sha)) {
        keep(result.remoteBranches, branch, taskId, `unmerged: not in ${base}`);
      } else {
        doomed.push({
          target: branch,
          taskId,
          sha,
          removed: true,
          reason: `merged into ${base}`,
          bytes: 0,
        });
      }
    }
    remoteProven.push(...doomed);
  }

  // ── Deletes, each leased to the sha its proof read ──────────────────────
  deps.afterProof?.();
  for (const item of localProven) {
    // update-ref deletes only while the tip is still the proven sha.
    if (
      !dryRun &&
      git(root, ['update-ref', '-d', `refs/heads/${item.target}`, item.sha ?? '']) === null
    ) {
      result.localBranches.push({ ...item, removed: false, reason: 'tip moved after the proof' });
      continue;
    }
    if (!dryRun) auditBranchDelete(root, actor, item.target, item.taskId, item.sha ?? '', 'local');
    result.localBranches.push(item);
  }
  for (let i = 0; i < remoteProven.length; i += REMOTE_DELETE_BATCH) {
    const batch = remoteProven.slice(i, i + REMOTE_DELETE_BATCH);
    const deleted = dryRun ? null : leasedRemoteDelete(root, batch);
    for (const item of batch) {
      if (deleted !== null && !deleted.has(item.target)) {
        result.remoteBranches.push({
          ...item,
          removed: false,
          reason: 'tip moved after the proof, or the push failed',
        });
        continue;
      }
      if (!dryRun)
        auditBranchDelete(root, actor, item.target, item.taskId, item.sha ?? '', 'origin');
      result.remoteBranches.push(item);
    }
  }

  // ── Repository copies nested inside worktrees ─────────────────────────────
  const projectRoots = new Set(lines(git(root, ['rev-list', '--max-parents=0', base])));
  let worktreeDirs: string[] = [];
  try {
    worktreeDirs = worktreeRoots.flatMap((worktreeRoot) => {
      try {
        return readdirSync(worktreeRoot)
          .filter((name) => sweepIds === null || sweepIds.has(name))
          .map((n) => join(worktreeRoot, n))
          .filter((d) => insideRoot(d, worktreeRoot));
      } catch {
        return [];
      }
    });
  } catch {
    worktreeDirs = [];
  }
  for (const dir of worktreeDirs) {
    if (removedPaths.has(dir)) continue;
    // A copy inside a live task's worktree may be someone's working directory:
    // only a worktree whose task is in scope (done or cancelled) is entered.
    const owner = basename(dir);
    const ownerInScope = /^T\d+$/.test(owner) && (await inScope(owner));
    for (const nested of findNestedRepos(dir)) {
      const roots = lines(git(nested, ['rev-list', '--max-parents=0', 'HEAD']));
      if (!roots.some((r) => projectRoots.has(r))) continue; // another project's repo
      if (!ownerInScope) {
        keep(result.nestedCopies, nested, /^T\d+$/.test(owner) ? owner : null, 'task active');
        continue;
      }
      // A `.git` file is a linked worktree, possibly in use: the worktree tools own it.
      if (!lstatSync(join(nested, '.git')).isDirectory()) {
        keep(result.nestedCopies, nested, null, 'a linked worktree, not a copy');
        continue;
      }
      if (!worktreeRoots.some((r) => insideRoot(nested, r))) {
        keep(result.nestedCopies, nested, null, 'not a real directory inside the worktree root');
        continue;
      }
      const unprovenNested = copyContent(nested);
      if (unprovenNested !== null) {
        keep(result.nestedCopies, nested, null, unprovenNested);
        continue;
      }
      const tips = nestedTips(nested);
      // Count commits reachable from the copy's tips but from no origin ref; an
      // object unknown here fails the call, which also keeps the copy.
      const notOnOrigin =
        tips === null
          ? null
          : git(root, ['rev-list', '--count', ...new Set(tips), '--not', '--remotes=origin']);
      const unpushed = notOnOrigin === null || notOnOrigin !== '0';
      if (unpushed) {
        keep(result.nestedCopies, nested, null, 'holds commits not on origin');
        continue;
      }
      const bytes = diskBytes(nested);
      if (!dryRun) {
        deps.beforeRemove?.(nested);
        const late = copyContent(nested);
        if (late !== null || !worktreeRoots.some((r) => insideRoot(nested, r))) {
          keep(result.nestedCopies, nested, null, `changed during cleanup: ${late ?? 'moved'}`);
          continue;
        }
        try {
          napiRemoveDir({ path: nested });
        } catch {
          // verified below
        }
        if (existsSync(nested)) {
          keep(result.nestedCopies, nested, null, 'removal failed');
          continue;
        }
        pruneWorktreeRegistry(root);
      }
      result.nestedCopies.push({
        target: nested,
        taskId: null,
        removed: true,
        reason: 'clean copy of this repository; every commit is on origin',
        bytes,
      });
      result.bytesReclaimed += bytes;
    }
  }
  return result;
}

/**
 * Record a deleted branch with its tip, so a mistaken delete is one command to
 * undo: `git branch <b> <sha>` locally, `git push origin <sha>:refs/heads/<b>`
 * on origin.
 */
function auditBranchDelete(
  root: string,
  actor: string,
  branch: string,
  taskId: string | null,
  sha: string,
  where: 'local' | 'origin',
): void {
  const restore =
    where === 'local'
      ? `git branch ${branch} ${sha}`
      : `git push origin ${sha}:refs/heads/${branch}`;
  appendWorktreeAuditEntry(root, {
    actor,
    action: 'prune',
    target: where === 'local' ? branch : `origin/${branch}`,
    branch,
    ...(taskId !== null ? { taskId } : {}),
    reason: `merged-cleanup: deleted ${where} branch at ${sha}; restore with ${restore}`,
    success: true,
  });
}

/**
 * Delete `origin` branches, each under its own lease: a ref whose tip is no
 * longer the proven sha is rejected, not deleted.
 *
 * @returns The branches `origin` reports deleted (`--porcelain`).
 */
function leasedRemoteDelete(root: string, items: readonly MergedCleanupItem[]): Set<string> {
  const args = ['-C', root, 'push', '--porcelain', 'origin'];
  for (const it of items) args.push(`--force-with-lease=refs/heads/${it.target}:${it.sha ?? ''}`);
  for (const it of items) args.push(`:refs/heads/${it.target}`);
  // A rejected ref fails the push; its porcelain report is still on stdout.
  const out =
    spawnSync(
      'git',
      args,
      boundedExecOptions({ encoding: 'utf8', timeout: 120_000, env: discoveryEnv() }),
    ).stdout ?? '';
  const deleted = new Set<string>();
  for (const line of lines(out)) {
    const [flag, refs] = line.split('\t');
    const ref = refs?.split(':')[1] ?? '';
    if (flag === '-' && ref.startsWith('refs/heads/')) deleted.add(ref.slice('refs/heads/'.length));
  }
  return deleted;
}

/** Head branches of open pull requests, or `null` when `gh` cannot say. */
function openPrHeads(root: string): Set<string> | null {
  try {
    const out = execFileSync(
      'gh',
      [
        'pr',
        'list',
        '--state',
        'open',
        '--limit',
        '1000',
        '--json',
        'headRefName',
        '--jq',
        '.[].headRefName',
      ],
      boundedExecOptions({
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 60_000,
      }),
    );
    return new Set(lines(out));
  } catch {
    return null;
  }
}
