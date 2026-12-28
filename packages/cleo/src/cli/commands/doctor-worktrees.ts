import { auditWorktrees } from '@cleocode/core/doctor/worktrees.js';
import { getProjectRoot, resolveStoreOwnerRoot } from '@cleocode/core/project-scope';
import { listTasksOpenAfterMerge } from '@cleocode/core/worktree/list';
import { defineCommand } from '../lib/define-cli-command.js';
import { cliOutput } from '../renderers/index.js';

/** Read-only recovery inventory for the repository, including linked checkouts. */
export const doctorWorktreesCommand = defineCommand({
  meta: {
    name: 'worktrees',
    description:
      'List dirty and untracked files, local-only commits, merges, rebases and missing upstreams by worktree and task, and name each task still pending after its pull request merged. Uses local remote-tracking refs without fetching.',
  },
  async run() {
    const root = resolveStoreOwnerRoot(getProjectRoot());
    const report = await auditWorktrees(root);
    const open = await listTasksOpenAfterMerge(root);
    // T15348: null, never an empty list, when the task store could not answer.
    const openAfterMerge = open.success ? open.data : null;
    cliOutput(
      { ...report, openAfterMerge },
      { command: 'doctor', operation: 'doctor.worktrees.run' },
    );
    if (report.summary.incomplete && !process.exitCode) process.exitCode = 1;
  },
});
