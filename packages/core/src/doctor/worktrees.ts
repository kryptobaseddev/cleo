/** Read-only checkout recovery after an interrupted session (T15781). */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { WorktreeRecoveryEntry, WorktreeRecoverySummary } from '@cleocode/contracts/doctor.js';
import { parseBranchBindings } from '@cleocode/worktree/branch-binding.js';
import {
  DEADLINE_EXCEEDED,
  filterConfig,
  runBoundedGit,
  withDeadline,
} from '../git/bounded-git.js';
import { runWithConcurrency } from '../lib/concurrency.js';
import { parseProbeConfig } from '../nexus/git-state.js';
import { parseResumeRefs, readResumeCheckouts, readResumeRefs } from '../sessions/resume-git.js';
import { taskIdFromBranch } from '../worktree/sentinel-index.js';

async function inspectCheckout(entry: WorktreeRecoveryEntry, deadline: number) {
  const opts = { cwd: entry.path, deadline };
  const dir = await runBoundedGit(['rev-parse', '--absolute-git-dir', '--show-prefix'], opts);
  // A stale registration inside another checkout must not report its parent's files.
  const [gitDir, prefix] = dir.stdout.split('\n');
  if (dir.code !== 0 || !gitDir || prefix !== '') return;
  const files = await withDeadline(
    readdir(gitDir).catch(() => null),
    opts.deadline,
  );
  if (files && files !== DEADLINE_EXCEEDED) {
    entry.mergeInProgress = files.includes('MERGE_HEAD');
    const rebase = files.find((name) => name === 'rebase-merge' || name === 'rebase-apply');
    entry.rebaseInProgress = !!rebase;
    // During rebase HEAD is detached. Include the original branch's unpublished commits too.
    if (rebase && !entry.branch) {
      const ref = await withDeadline(
        readFile(join(gitDir, rebase, 'head-name'), 'utf8').catch(() => null),
        opts.deadline,
      );
      if (typeof ref === 'string' && ref.startsWith('refs/heads/')) {
        entry.branch = ref.trimEnd().slice('refs/heads/'.length);
        entry.taskId ??= taskIdFromBranch(entry.branch);
      }
    }
  }
  const config = await runBoundedGit(
    [
      'config',
      '-z',
      '--get-regexp',
      '^(filter\\..+\\.(clean|smudge|process)|branch\\..+\\.cleotask)$',
    ],
    opts,
  );
  if (config.code !== 0 && config.code !== 1) return;
  if (entry.branch && !entry.taskId) {
    entry.taskId = parseBranchBindings(config.stdout).get(entry.branch)?.task ?? null;
  }
  const status = await runBoundedGit(
    ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all'],
    {
      ...opts,
      config: filterConfig(parseProbeConfig(config.stdout).filters),
    },
  );
  if (status.code !== 0) return;
  entry.dirtyTracked = [];
  entry.untracked = [];
  for (const record of status.stdout.split('\0')) {
    if (!record) continue;
    const paths = record.startsWith('?? ') ? entry.untracked : entry.dirtyTracked;
    paths.push(record.slice(3));
  }
}

/**
 * List files and commits at risk without fetching, running filters or refreshing indexes.
 *
 * @remarks
 * Remote-tracking refs are a local snapshot. A probe that reaches its deadline
 * leaves the corresponding fields null and identifies the missing check in unassessed.
 *
 * @param root - Main checkout of the repository to inspect.
 * @param options - `waitMs`: longest total wait; `select`: inspect only these checkouts, in this order.
 * @returns All registered checkouts, summary counts and elapsed milliseconds. Failed probes are listed per checkout.
 * @example
 * ```ts
 * const { summary } = await auditWorktrees(process.cwd());
 * ```
 */
export async function auditWorktrees(
  root: string,
  options: {
    waitMs?: number;
    select?: (
      checkouts: Awaited<ReturnType<typeof readResumeCheckouts>>['checkouts'],
    ) => typeof checkouts;
  } = {},
) {
  const start = Date.now();
  const deadline = start + (options.waitMs ?? 30_000);
  const [{ checkouts }, raw] = await Promise.all([
    readResumeCheckouts(root, deadline),
    readResumeRefs(root, deadline),
  ]);
  const { heads, upstream } = parseResumeRefs(raw);
  const commits = new Map<string, Promise<string[] | null>>();
  async function localOnly(tips: string[]) {
    const result = await runBoundedGit(['rev-list', ...tips, '--not', '--remotes', '--'], {
      cwd: root,
      deadline,
    });
    return result.code === 0 ? result.stdout.split('\n').filter(Boolean) : null;
  }

  const worktrees = await runWithConcurrency(
    options.select?.(checkouts) ?? checkouts,
    8,
    async (tree): Promise<WorktreeRecoveryEntry> => {
      const { head } = tree;
      const entry: WorktreeRecoveryEntry = {
        ...tree,
        dirtyTracked: null,
        untracked: null,
        localOnlyCommits: null,
        mergeInProgress: null,
        rebaseInProgress: null,
        upstream: null,
        missingUpstream: null,
        unassessed: [],
      };
      await inspectCheckout(entry, Math.min(deadline, Date.now() + 5000));
      if (entry.mergeInProgress === null) entry.unassessed.push('Git operation');
      if (entry.dirtyTracked === null) entry.unassessed.push('file status');
      const branchRef = entry.branch && 'refs/heads/' + entry.branch;
      if (raw === null) entry.unassessed.push('upstream');
      else {
        entry.upstream = branchRef ? (upstream.get(branchRef) ?? null) : null;
        entry.missingUpstream = !entry.upstream || !heads.has(entry.upstream);
      }
      const original = entry.rebaseInProgress && branchRef ? heads.get(branchRef) : undefined;
      const tips = head && !/^0+$/.test(head) ? [head] : [];
      if (original && original !== head) tips.push(original);
      if (tips.length) {
        const key = tips.join(' ');
        const pending = commits.get(key) ?? localOnly(tips);
        commits.set(key, pending);
        entry.localOnlyCommits = await pending;
      } else if (head) entry.localOnlyCommits = [];
      if (!entry.localOnlyCommits) entry.unassessed.push('local commits');
      return entry;
    },
  );
  const summary: WorktreeRecoverySummary = {
    total: worktrees.length,
    dirty: worktrees.filter((t) => t.dirtyTracked?.length).length,
    untracked: worktrees.filter((t) => t.untracked?.length).length,
    unpushed: worktrees.filter((t) => t.localOnlyCommits?.length).length,
    merging: worktrees.filter((t) => t.mergeInProgress).length,
    rebasing: worktrees.filter((t) => t.rebaseInProgress).length,
    missingUpstream: worktrees.filter((t) => t.missingUpstream).length,
    incomplete: worktrees.filter((t) => t.unassessed.length).length,
    command: 'cleo doctor worktrees',
  };
  return {
    summary,
    worktrees,
    registered: checkouts.length,
    hasRemote: [...heads.keys()].some((ref) => ref.startsWith('refs/remotes/')),
    durationMs: Date.now() - start,
  };
}
