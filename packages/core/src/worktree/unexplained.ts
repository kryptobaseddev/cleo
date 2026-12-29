/**
 * Worktrees and branches nobody accounts for (T16296): `git worktree add` by
 * hand leaves its row in the lifecycle log through the managed post-checkout
 * hook; whatever the hook missed (not installed, `--no-checkout`) is recorded
 * here the first time CLEO lists the project's worktrees.
 *
 * @task T16296
 */

import { execFileSync } from 'node:child_process';
import type {
  BranchMaker,
  UnexplainedWorktreesResult,
  WorktreeUnexplainedReason,
} from '@cleocode/contracts';
import { boundedExecOptions } from '@cleocode/paths';
import type { BranchBindingConfig } from '@cleocode/worktree/branch-binding.js';
import { appendWorktreeAuditEntry } from './audit.js';
import { PROTECTED_BRANCHES } from './publish.js';
import {
  enumerateWorktrees,
  listWorktreeBindings,
  type PorcelainEntry,
  taskIdFromBranch,
  worktreeRecordReader,
  worktreeTaskId,
} from './sentinel-index.js';

/**
 * Record each linked worktree the lifecycle log does not know: path, branch
 * and task, with the maker unknown: whoever made the branch need not have made
 * this worktree. Best effort, one row per worktree; it never fails the listing that calls it.
 *
 * @param projectRoot - Absolute path to the project root.
 * @param linked - The linked worktrees (not the primary checkout).
 * @example
 * ```ts
 * recordUnseenWorktrees('/repo', enumerateWorktrees('/repo').slice(1));
 * ```
 */
export function recordUnseenWorktrees(
  projectRoot: string,
  linked: readonly PorcelainEntry[],
): void {
  const explain = worktreeRecordReader(projectRoot);
  const unseen = linked.filter((entry) => explain(entry.path, null).record === undefined);
  for (const { path, branch } of unseen) {
    const taskId = worktreeTaskId(branch, path);
    appendWorktreeAuditEntry(projectRoot, {
      actor: 'unknown',
      action: 'discover',
      target: path,
      branch,
      ...(taskId !== null ? { taskId } : {}),
      reason: 'first-seen',
      success: true,
    });
  }
}

/** Who the branch's own binding names, or undefined when it names nobody. */
function branchMaker(binding: BranchBindingConfig | undefined): BranchMaker | undefined {
  if (!binding?.session && !binding?.agent && !binding?.conversation) return undefined;
  return {
    ...(binding.agent ? { agent: binding.agent } : {}),
    ...(binding.session ? { sessionId: binding.session } : {}),
    ...(binding.conversation ? { conversation: binding.conversation } : {}),
  };
}

/**
 * Every linked worktree, and every local branch without one, whose maker or
 * task no record names. Reads git, the lifecycle log and the sentinel index;
 * no task store and no disposal proof.
 *
 * @param projectRoot - Absolute path to the project root.
 * @returns The unexplained worktrees and branches, and how many were checked.
 * @throws Error when git cannot list the worktrees or branches.
 * @example
 * ```ts
 * (await listUnexplainedWorktrees('/repo')).worktrees[0]?.unexplained; // ['maker-unknown']
 * ```
 */
export async function listUnexplainedWorktrees(
  projectRoot: string,
): Promise<UnexplainedWorktreesResult> {
  // git lists the primary checkout first.
  const linked = enumerateWorktrees(projectRoot).slice(1);
  recordUnseenWorktrees(projectRoot, linked);
  const explain = worktreeRecordReader(projectRoot);
  const paths = new Set(linked.map((entry) => entry.path));
  const bound = listWorktreeBindings(projectRoot);
  const { readBranchBindings } = await import('@cleocode/worktree/branch-binding.js');
  const bindings = readBranchBindings(projectRoot);
  const worktrees = bound
    .filter((row) => paths.has(row.path))
    .map((row) => {
      const maker = branchMaker(bindings.get(row.branch));
      return {
        ...row,
        ...explain(row.path, row.taskId),
        ...(maker ? { branchMaker: maker } : {}),
      };
    })
    .filter((row) => row.unexplained !== undefined);
  const checkedOut = new Set(bound.map((row) => row.branch));
  const refs = execFileSync(
    'git',
    ['for-each-ref', '--format=%(refname:lstrip=2) %(committerdate:iso-strict)', 'refs/heads'],
    boundedExecOptions({ cwd: projectRoot, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }),
  )
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split(' ') as [string, string])
    .filter(
      ([branch]) =>
        !checkedOut.has(branch) &&
        !PROTECTED_BRANCHES.has(branch) &&
        !branch.startsWith('release/'),
    );
  const branches = refs.flatMap(([branch, lastCommit]) => {
    const binding = bindings.get(branch);
    const taskId = binding?.task ?? taskIdFromBranch(branch);
    const unexplained: WorktreeUnexplainedReason[] = [
      ...(branchMaker(binding) ? [] : (['maker-unknown'] as const)),
      ...(taskId === null ? (['no-task'] as const) : []),
    ];
    return unexplained.length > 0 ? [{ branch, taskId, lastCommit, unexplained }] : [];
  });
  return {
    worktrees,
    branches,
    checked: { worktrees: linked.length, branches: refs.length },
  };
}
