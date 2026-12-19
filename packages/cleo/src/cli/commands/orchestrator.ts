/**
 * `cleo orchestrator`: the system-tier Cleo orchestrator (T15166).
 *
 * - `status`   the record, this device, every registered project and the live
 *               sessions on this device; works from any directory.
 * - `register` create the record if missing (install and upgrade do this
 *               already); `--name` records the owner's chosen name.
 *
 * Logic lives in `@cleocode/core/system/orchestrator.js`; this file only
 * dispatches. Spec: `cleo docs fetch cleo-orchestrator`.
 *
 * @task T15166
 */

import { defineCommand } from '../lib/define-cli-command.js';
import { cliError, cliOutput } from '../renderers/index.js';

const outputArgs = {
  json: { type: 'boolean', description: 'Output as JSON' },
  human: { type: 'boolean', description: 'Force human-readable output' },
  quiet: { type: 'boolean', description: 'Suppress non-essential output' },
} as const;

/** `cleo orchestrator status`. */
const statusSubcommand = defineCommand({
  meta: {
    name: 'status',
    description:
      'Show the system-tier orchestrator, this device, every registered project and the live sessions (any directory).',
  },
  args: { ...outputArgs },
  async run() {
    const { getOrchestratorStatus } = await import('@cleocode/core/system/orchestrator.js');
    const status = await getOrchestratorStatus();
    cliOutput(status, {
      command: 'orchestrator',
      operation: 'orchestrator.status',
      message: status.registered
        ? `orchestrator '${status.orchestrator?.name}' on ${status.device.hostname}: ${status.projects.length} project(s), ${status.agents.length} live session(s)`
        : 'no orchestrator registered',
    });
  },
});

/** `cleo orchestrator register [--name <name>]`. */
const registerSubcommand = defineCommand({
  meta: {
    name: 'register',
    description:
      "Register the system-tier orchestrator if missing (idempotent); --name records the owner's chosen name.",
  },
  args: {
    name: {
      type: 'string',
      description: "Owner-chosen orchestrator name (lowercase kebab-case); default 'cleo'",
    },
    'dry-run': { type: 'boolean', description: 'Show what would change without writing' },
    ...outputArgs,
  },
  async run({ args }) {
    const [{ registerOrchestrator }, { CleoError }] = await Promise.all([
      import('@cleocode/core/system/orchestrator.js'),
      import('@cleocode/core/errors.js'),
    ]);
    try {
      const result = await registerOrchestrator({
        trigger: 'manual',
        name: typeof args.name === 'string' ? args.name : undefined,
        dryRun: args['dry-run'] === true,
      });
      cliOutput(result, {
        command: 'orchestrator',
        operation: 'orchestrator.register',
        message: `orchestrator ${result.outcome} (${result.path})`,
      });
      if (result.outcome === 'invalid') process.exitCode = 1;
    } catch (err) {
      if (err instanceof CleoError) {
        cliError(err.message, err.code, { name: 'CleoError', fix: err.fix });
        process.exitCode = err.code;
        return;
      }
      throw err;
    }
  },
});

/**
 * `cleo orchestrator` command group.
 *
 * @task T15166
 */
export const orchestratorCommand = defineCommand({
  meta: {
    name: 'orchestrator',
    description:
      'The system-tier Cleo orchestrator above every project: status (any directory) and register.',
  },
  subCommands: {
    status: statusSubcommand,
    register: registerSubcommand,
  },
});
