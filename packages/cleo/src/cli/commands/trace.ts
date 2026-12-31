/**
 * `cleo trace`: what belongs to a task, criterion, goal or plan, both ways (T16618).
 *
 * @task T16618
 */

import { getProjectRoot } from '@cleocode/core/paths.js';
import { defineCommand } from '../lib/define-cli-command.js';
import { cliError, cliOutput } from '../renderers/index.js';

/**
 * `cleo trace <id>`: the tasks, criteria, goals and plans linked to one of them. Read-only.
 *
 * @task T16618
 */
export const traceCommand = defineCommand({
  meta: {
    name: 'trace',
    description:
      'Show in one call what belongs to a task, criterion, goal or plan of this project, both ways: its tasks, criteria with what proves them, goals and plans, also across a split or combine. Read-only.',
  },
  args: {
    what: {
      type: 'positional',
      description:
        'T123, T123#AC1, a goal, a goal criterion (ship-a#C2), or the slug or id of a plan',
      required: true,
    },
  },
  async run({ args }) {
    const { trace } = await import('@cleocode/core/goal/trace.js');
    const result = await trace(getProjectRoot(), String(args.what).trim());
    if (!result.success) {
      cliError(result.error.message, result.error.code, { fix: result.error.fix });
      process.exitCode = result.error.exitCode ?? 1;
      return;
    }
    cliOutput(result.data, { command: 'trace', operation: 'trace' });
  },
});
