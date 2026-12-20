/**
 * `cleo orchestrator`: the system-tier Cleo orchestrator (T15166).
 *
 * - `status`   the record, this device, every registered project and the live
 *               sessions on this device; works from any directory.
 * - `register` create the record if missing (install and upgrade do this
 *               already); `--name` records the owner's chosen name.
 * - `tail`     stream worker lifecycle events for an epic (ADR-071 event
 *               bus, T1652; defined in `./event.ts`).
 *
 * Logic lives in `@cleocode/core/system/orchestrator.js`; this file only
 * dispatches. Spec: `cleo docs fetch cleo-orchestrator`.
 *
 * @task T15166
 */

import { asCleoErrorLike } from '../cleo-error-like.js';
import { defineCommand } from '../lib/define-cli-command.js';
import { cliError, cliOutput } from '../renderers/index.js';
import { orchestratorTailSub } from './event.js';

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
        ? `orchestrator '${status.orchestrator?.name}' on ${status.device.hostname}: ${status.projects.length} project(s), ${status.agents.length} active session row(s) (${status.agentsNote})`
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
    const { registerOrchestrator } = await import('@cleocode/core/system/orchestrator.js');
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
      const typed = asCleoErrorLike(err);
      if (!typed) throw err;
      cliError(typed.message, typed.code, { name: 'CleoError', fix: typed.fix });
      process.exitCode = typed.code;
    }
  },
});

/**
 * `cleo orchestrator` command group.
 *
 * @task T15166
 */
export const systemOrchestratorCommand = defineCommand({
  meta: {
    name: 'orchestrator',
    description:
      'The system-tier Cleo orchestrator above every project: status (any directory), register, and tail (worker event logs).',
  },
  subCommands: {
    status: statusSubcommand,
    register: registerSubcommand,
    tail: orchestratorTailSub,
  },
});
