/**
 * `cleo merge-close --pr <N> [--dry-run]` (T14878): re-judge one PR's `cleo/merge-close` status
 * in the foreground, bypassing the posted-status cache, and print what was posted (state,
 * description, head) or the merged PR's outcome. A refresh that did not happen exits non-zero
 * with the reason and a fix, never silently. Thin glue over core `refreshMergeCloseStatus`.
 *
 * @task T14878
 */

import { defineCommand } from '../lib/define-cli-command.js';
import { cliError, cliOutput } from '../renderers/index.js';

/** `cleo merge-close` — refresh one PR's cleo/merge-close status now. */
export const mergeCloseCommand = defineCommand({
  meta: {
    name: 'merge-close',
    description:
      "Re-judge one PR's cleo/merge-close status now, in the foreground: posts it on an open PR's head even when unchanged, applies a merged PR, and automatically reclaims a dead or recycled local .cleo/merge-sweep.lock (foreign/legacy locks expire after the heartbeat window); exits non-zero with the reason when nothing was refreshed",
  },
  args: {
    pr: { type: 'string', description: 'The PR number', required: true },
    'dry-run': {
      type: 'boolean',
      description: 'Judge the PR and print the status it would get; post and record nothing',
    },
  },
  async run({ args }) {
    const raw = String(args.pr ?? '');
    if (!/^[1-9]\d*$/.test(raw)) {
      cliError(`--pr takes a PR number, got "${raw}"`, 6, {
        name: 'E_VALIDATION',
        fix: 'cleo merge-close --pr <number>',
      });
      process.exitCode = 6;
      return;
    }
    const [{ getProjectRoot }, { refreshMergeCloseStatus }] = await Promise.all([
      import('@cleocode/core/paths.js'),
      import('@cleocode/core/tasks/merge-close.js'),
    ]);
    const result = await refreshMergeCloseStatus(getProjectRoot(), Number(raw), {
      dryRun: args['dry-run'] === true,
    });
    if (!result.refreshed) {
      cliError(`cleo/merge-close not refreshed for PR #${result.prNumber}: ${result.reason}`, 1, {
        name: 'E_MERGE_CLOSE_NOT_REFRESHED',
        fix: result.fix,
      });
      process.exitCode = 1;
      return;
    }
    cliOutput(result, { command: 'merge-close', operation: 'tasks.mergeClose.refresh' });
  },
});
