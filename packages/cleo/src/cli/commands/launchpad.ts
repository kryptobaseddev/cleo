/**
 * CLI command group: cleo launchpad (T15316).
 *
 * `status` reads what this computer's CLEO is and the next question for the
 * person; it never asks, writes or uses the network (the CLI entry skips its
 * startup writes for it). `later` records that answer. Logic lives in
 * `@cleocode/core/onboarding/status`.
 *
 * @task T15316
 * @epic T15310
 */

import { defineCommand, showUsage } from '../lib/define-cli-command.js';
import { cliOutput } from '../renderers/index.js';

const statusSubcommand = defineCommand({
  meta: {
    name: 'status',
    description:
      'Read-only: whether CLEO on this computer is new, updated or legacy, what is known about the account, and the next question for the person with the command behind each answer. Never asks, writes or uses the network.',
  },
  async run() {
    const [status, { getProjectRoot }, { isCiEnvironment }, { promptAllowed }] = await Promise.all([
      import('@cleocode/core/onboarding/status.js'),
      import('@cleocode/core/project-scope'),
      import('../lib/update-notice.js'),
      import('../lib/prompt-allowed.js'),
    ]);
    let projectRoot: string | undefined;
    try {
      projectRoot = getProjectRoot();
    } catch {
      // Outside a project: only this computer's own data counts.
    }
    const result = await status.readOnboardingStatus({
      context: status.resolveOnboardingContext({
        ci: isCiEnvironment(process.env),
        canPrompt: promptAllowed(),
        env: process.env,
      }),
      ...(projectRoot !== undefined ? { projectRoot } : {}),
    });
    cliOutput(result, { command: 'launchpad-status', operation: 'launchpad.status' });
  },
});

const laterSubcommand = defineCommand({
  meta: {
    name: 'later',
    description: 'Answer "later": cleo launchpad status has no question for 7 days.',
  },
  async run() {
    const { deferOnboardingQuestion } = await import('@cleocode/core/onboarding/status.js');
    cliOutput(await deferOnboardingQuestion(), {
      command: 'launchpad-later',
      operation: 'launchpad.later',
    });
  },
});

/** Root `cleo launchpad` command group. */
export const launchpadCommand = defineCommand({
  meta: {
    name: 'launchpad',
    description: 'Onboarding: what this computer needs next (status), or ask later (later).',
  },
  subCommands: { status: statusSubcommand, later: laterSubcommand },
  async run({ cmd, rawArgs }) {
    const firstArg = rawArgs?.find((a) => !a.startsWith('-'));
    if (firstArg && cmd.subCommands && firstArg in cmd.subCommands) return;
    await showUsage(cmd);
  },
});
