/**
 * CLI plan command - composite planning view.
 *
 * Renders a task prioritization view: in-progress epics, ready tasks, blocked
 * tasks, and open bugs with scoring. Use when deciding what to work on next.
 * `cleo plan start` makes the goal of a plan document (T16618).
 *
 * @task T4914
 * @epic T4454
 * @task T487
 */

import { defineCommand } from 'citty';
import { dispatchFromCli } from '../../dispatch/adapters/cli.js';
import { rejectPositionals } from '../lib/strict-args.js';
import { planStartSubCommand } from './plan-start.js';

/**
 * cleo plan — task prioritization view with scoring.
 *
 * Dispatches to `tasks.plan` via the query gateway.
 */
export const planCommand = defineCommand({
  meta: {
    name: 'plan',
    description:
      'Task prioritization view: in-progress epics, ready tasks, blocked tasks, open bugs with scoring. Use when deciding what to work on next.',
  },
  subCommands: { start: planStartSubCommand },
  async run({ rawArgs }) {
    // citty runs the parent after its subcommand.
    if (rawArgs.find((arg) => !arg.startsWith('-')) === 'start') return;
    await dispatchFromCli(
      'query',
      'tasks',
      'plan',
      {},
      { command: 'plan', operation: 'tasks.plan' },
    );
  },
});

rejectPositionals(planCommand, { instead: ['cleo plan', 'cleo show <taskId>'] });
