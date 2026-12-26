/**
 * CLI command: cleo dedupe --pr <n> — list every task naming a pull request (T14920).
 *
 * Several agents filing their own task for one PR left three tasks for it.
 * This lists every task (any status but archived) whose title or description
 * names the PR, so the duplicates can be folded. The read is bounded by
 * `--limit` per search form, and `unscanned` says how many candidates it left. Logic lives in
 * `@cleocode/core/tasks/reference-duplicates`.
 *
 * @task T14920
 * @epic T14918
 */

import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { defineCommand } from '../lib/define-cli-command.js';
import { cliError, cliOutput } from '../renderers/index.js';

/** Native citty command for `cleo dedupe --pr <n>`. */
export const dedupeCommand = defineCommand({
  meta: {
    name: 'dedupe',
    description:
      'List every task whose title or description names a pull request: cleo dedupe --pr <n>',
  },
  args: {
    pr: { type: 'string', description: 'Pull request number (e.g. 3171 or #3171)', required: true },
    limit: {
      type: 'string',
      description: 'Most candidate rows read per search form of the PR (default 200)',
      default: '200',
    },
  },
  async run({ args }) {
    const raw = String(args.pr ?? '').replace(/^#/, '');
    if (!/^\d+$/.test(raw)) {
      cliError(
        `dedupe: --pr needs a pull request number, got "${args.pr}"`,
        ExitCode.INVALID_INPUT,
        {
          name: 'E_INVALID_INPUT',
          fix: 'cleo dedupe --pr 3171',
        },
      );
      process.exit(ExitCode.INVALID_INPUT);
      return;
    }
    const pr = Number(raw);
    const limit = Number(args.limit);
    if (!Number.isInteger(limit) || limit < 1) {
      cliError(
        `dedupe: --limit needs a positive integer, got "${args.limit}"`,
        ExitCode.INVALID_INPUT,
        {
          name: 'E_INVALID_INPUT',
          fix: `cleo dedupe --pr ${pr} --limit 200`,
        },
      );
      process.exit(ExitCode.INVALID_INPUT);
      return;
    }
    const { findTasksNamingReferences } = await import(
      '@cleocode/core/tasks/reference-duplicates.js'
    );
    const { getProjectRoot } = await import('@cleocode/core/project-scope');
    const { matches, unscanned } = await findTasksNamingReferences(
      { prs: [pr], branches: [], tickets: [] },
      { cwd: getProjectRoot(), limit },
    );
    cliOutput(
      {
        pr,
        count: matches.length,
        tasks: matches,
        unscanned,
        ...(unscanned > 0 && {
          more: `${unscanned} candidate row(s) left unread; rerun with a higher --limit to read them`,
        }),
      },
      { command: 'dedupe', operation: 'tasks.dedupe' },
    );
  },
});
