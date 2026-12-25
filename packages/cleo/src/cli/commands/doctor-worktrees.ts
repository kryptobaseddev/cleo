import { auditWorktrees } from '@cleocode/core/doctor/worktrees.js';
import { getProjectRoot, resolveStoreOwnerRoot } from '@cleocode/core/project-scope';
import { defineCommand } from '../lib/define-cli-command.js';
import { cliOutput } from '../renderers/index.js';

/** Read-only recovery inventory for the repository, including linked checkouts. */
export const doctorWorktreesCommand = defineCommand({
  meta: {
    name: 'worktrees',
    description:
      'List dirty and untracked files, local-only commits, merges, rebases and missing upstreams by worktree and task. Uses local remote-tracking refs without fetching.',
  },
  async run() {
    const report = await auditWorktrees(resolveStoreOwnerRoot(getProjectRoot()));
    cliOutput(report, { command: 'doctor', operation: 'doctor.worktrees.run' });
    if (report.summary.incomplete && !process.exitCode) process.exitCode = 1;
  },
});
