/**
 * `cleo plan start`: make the goal of a plan (T16618). Mounted by `plan.ts`.
 *
 * @task T16618
 */

import { getProjectRoot } from '@cleocode/core/paths.js';
import { defineCommand } from '../lib/define-cli-command.js';
import { cliError, cliOutput } from '../renderers/index.js';

/**
 * `cleo plan start <task or plan>`: draft the goal of a plan, or show the one it has.
 *
 * @task T16618
 */
export const planStartSubCommand = defineCommand({
  meta: {
    name: 'start',
    description:
      'Make a goal from a plan: drafts it from the acceptance criteria of the task that owns the plan and links both. A plan that has a goal shows that one. Never starts the run.',
  },
  args: {
    plan: {
      type: 'positional',
      description: 'Task that owns the plan (T123), or the slug or id of the plan',
      required: true,
    },
  },
  async run({ args }) {
    const { startPlan } = await import('@cleocode/core/goal/plan-start.js');
    const result = await startPlan(getProjectRoot(), String(args.plan).trim());
    if (!result.success) {
      cliError(result.error.message, result.error.code, { fix: result.error.fix });
      process.exitCode = result.error.exitCode ?? 1;
      return;
    }
    cliOutput(result.data, { command: 'plan start', operation: 'plan.start' });
  },
});
