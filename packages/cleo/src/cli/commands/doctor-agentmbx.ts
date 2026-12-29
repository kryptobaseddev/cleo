/**
 * `cleo doctor agentmbx`: the host's one AgentMBX install, CLEO's tested
 * range, the adoption plan, and `agentmbx doctor --json` embedded as
 * reported (ADR-100 sections 2.1 and 2.2). Read-only: it never edits
 * mailbox state and never runs a check's `fix_command`.
 *
 * @task T14980
 */

import { defineCommand } from '../lib/define-cli-command.js';
import { cliOutput } from '../renderers/index.js';

/**
 * `cleo doctor agentmbx` subcommand. Exits 1 on a warning.
 *
 * @task T14980
 */
export const doctorAgentMbxCommand = defineCommand({
  meta: {
    name: 'agentmbx',
    description:
      "Only checks the host's AgentMBX installation against CLEO's tested range (read-only, agentmbx doctor --json embedded). Mail is read and sent with the mbx tools of your harness; a shell can send with agentmbx send.",
  },
  args: {
    json: { type: 'boolean', description: 'Output as JSON' },
    human: { type: 'boolean', description: 'Force human-readable output' },
    quiet: { type: 'boolean', description: 'Suppress non-essential output' },
  },
  async run() {
    const { checkAgentMbxHost } = await import('@cleocode/core/system/health.js');
    const check = await checkAgentMbxHost();
    cliOutput(check, { command: 'doctor', operation: 'doctor.agentmbx.run' });
    if (check.status !== 'ok' && (process.exitCode ?? 0) === 0) process.exitCode = 1;
  },
});
