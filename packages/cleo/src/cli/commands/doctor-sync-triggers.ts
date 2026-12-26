/**
 * `cleo doctor sync-triggers` — the project (or, with `--scope global`, the
 * global, T15146) store's trigger health, with an on-demand repair (journal
 * spec §2.3a rule 9; T12754).
 *
 * Read-only by default: the same `sync_triggers` row the full `cleo doctor`
 * report shows, including triggers that reference a missing table or column.
 * `--repair` runs the open pass's trigger steps now (recreate
 * `cleo_trigger_suspend`, re-run the owned DDL, make the capture triggers
 * match `sync.capture`) and reports the row before and after. A trigger CLEO
 * does not own is reported, never dropped.
 *
 * @task T12754
 */

import {
  repairSyncTriggers,
  syncTriggersDoctorCheck,
} from '@cleocode/core/doctor/sync-triggers.js';
import { getProjectRoot } from '@cleocode/core/paths.js';
import { defineCommand } from '../lib/define-cli-command.js';
import { cliError, cliOutput } from '../renderers/index.js';

/**
 * `cleo doctor sync-triggers` subcommand. Exits non-zero while the row is an
 * error (after the repair, when `--repair` is given).
 *
 * @task T12754
 */
export const doctorSyncTriggersCommand = defineCommand({
  meta: {
    name: 'sync-triggers',
    description:
      "Check the project (or --scope global) store's triggers: the suspension table, owned guard triggers, capture " +
      'triggers and triggers that reference a missing table or column. --repair fixes what CLEO owns.',
  },
  args: {
    repair: {
      type: 'boolean',
      description:
        'Recreate cleo_trigger_suspend, re-run the owned DDL of every differing trigger and make ' +
        'the capture triggers match sync.capture; reports the row before and after. Opens the ' +
        'store like any cleo command, so pending migrations are applied',
    },
    scope: {
      type: 'string',
      description: "Which store: 'project' (default) or 'global' (runs outside a project too)",
    },
    json: { type: 'boolean', description: 'Output as JSON' },
    human: { type: 'boolean', description: 'Force human-readable output' },
    quiet: { type: 'boolean', description: 'Suppress non-essential output' },
  },
  async run({ args }) {
    const scope = (args.scope as string | undefined) ?? 'project';
    if (scope !== 'project' && scope !== 'global') {
      cliError(`--scope must be 'project' or 'global' (received: ${scope})`, 'E_INVALID_INPUT', {
        fix: "Run 'cleo doctor sync-triggers --scope project' or 'cleo doctor sync-triggers --scope global'.",
      });
      process.exitCode = 6;
      return;
    }
    // The global store needs no project: never resolve one for it (T15146).
    const projectRoot = scope === 'global' ? undefined : getProjectRoot();
    if (args.repair === true) {
      const result = await repairSyncTriggers(projectRoot, scope);
      cliOutput(result, { command: 'doctor', operation: 'doctor.sync-triggers.run' });
      if (result.after.status === 'error') process.exitCode = 1;
      return;
    }
    const check = syncTriggersDoctorCheck(projectRoot, scope);
    cliOutput(check, { command: 'doctor', operation: 'doctor.sync-triggers.run' });
    if (check.status === 'error') process.exitCode = 1;
  },
});
