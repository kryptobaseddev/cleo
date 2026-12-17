/**
 * `cleo doctor bindings` — every branch, worktree and open PR checked against
 * the task it is bound to (T14995, owner decision D11268).
 *
 * Lists unbound and mis-bound branches (renamed, reused for a second task),
 * PRs (retargeted to another task, Closes: on an epic or an already-closed
 * task, no task at all) and worktrees, tasks with several open PRs and each
 * PR's role, and this project's worktrees with their task and owner session
 * (ownerless ones counted with their size). A dry run by default: `--apply`
 * sets the unambiguous branch bindings it proposes, each with its undo command,
 * compare-and-set: a binding changed since the plan is skipped as stale.
 *
 * @task T14995
 */

import { auditBranchBindings } from '@cleocode/core/doctor/branch-bindings.js';
import { getProjectRoot, resolveStoreOwnerRoot } from '@cleocode/core/paths.js';
import { defineCommand } from '../lib/define-cli-command.js';
import { cliOutput } from '../renderers/index.js';

/**
 * `cleo doctor bindings` subcommand. Exits 1 when a branch, worktree or PR is
 * mis-bound, so a script can gate on it.
 *
 * @task T14995
 */
export const doctorBindingsCommand = defineCommand({
  meta: {
    name: 'bindings',
    description:
      'Check every branch, worktree and open PR against the task it is bound to: unbound, renamed, ' +
      'reused and retargeted bindings, Closes: lines on epics or closed tasks, tasks with several ' +
      'open PRs, and worktree owners. Dry run unless --apply.',
  },
  args: {
    apply: {
      type: 'boolean',
      description: 'Set the proposed branch bindings (each repair lists its undo command)',
    },
    'skip-prs': { type: 'boolean', description: 'Do not read open PRs from gh' },
    json: { type: 'boolean', description: 'Output as JSON' },
    human: { type: 'boolean', description: 'Force human-readable output' },
    quiet: { type: 'boolean', description: 'Suppress non-essential output' },
  },
  async run({ args }) {
    // Inside a worktree the scope root is the worktree; branches belong to the main repository.
    const root = resolveStoreOwnerRoot(getProjectRoot());
    const result = await auditBranchBindings(root, {
      apply: args.apply === true,
      prs: args['skip-prs'] !== true,
    });
    const { misbound, unbound } = result.counts;
    cliOutput(result, {
      command: 'doctor',
      operation: 'doctor.bindings.run',
      message:
        `${misbound} mis-bound, ${unbound} unbound; ${result.repairs.length} repair(s) ` +
        `${result.dryRun ? 'proposed (dry run; --apply sets them)' : 'applied'}` +
        `${result.stale.length > 0 ? `, ${result.stale.length} skipped (binding changed since planned)` : ''}; ` +
        `${result.prsTruncated ? 'open-PR list hit its limit, later PRs unchecked; ' : ''}` +
        `${result.multiPrTasks.length} task(s) with several open PRs; ` +
        `${result.ownerless.count} ownerless worktree(s), ${Math.round(result.ownerless.sizeBytes / 1048576)} MB.`,
    });
    if (misbound > 0 && (process.exitCode === undefined || process.exitCode === 0)) {
      process.exitCode = 1;
    }
  },
});
