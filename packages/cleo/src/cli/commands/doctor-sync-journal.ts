/**
 * `cleo doctor sync-journal` — the repair diff of the project (or, with
 * `--scope global`, the global, T15146) store's suspect tables (journal spec
 * §4.4; S3d, T12987).
 *
 * Read-only by default: plans each suspect table's repair (the I, U and D
 * ops it would emit) and writes nothing. `--repair` seals pending captures,
 * emits the repair ops in a `repair` frame per table, seals them, verifies
 * the table (a clean rescan, the ledger equal to the count) and clears its
 * suspect key. A row that is gone without a recorded deletion is brought back
 * from the journal or named, never sent as deleted, unless `--delete-missing`
 * confirms the exact number (T16720).
 *
 * @task T12987
 */

import { runSyncRepair } from '@cleocode/core/doctor/sync-repair.js';
import { getProjectRoot } from '@cleocode/core/paths.js';
import { defineCommand } from '../lib/define-cli-command.js';
import { cliError, cliOutput } from '../renderers/index.js';

/**
 * `cleo doctor sync-journal` subcommand. Exits non-zero when the repair was refused
 * or a table stays suspect after `--repair`.
 *
 * @task T12987
 */
export const doctorSyncJournalCommand = defineCommand({
  meta: {
    name: 'sync-journal',
    description:
      "Plan the repair diff of the project (or --scope global) store's suspect tables (rows written uncaptured). " +
      '--repair emits the repair ops, seals them, verifies each table and clears its suspect mark.',
  },
  args: {
    repair: {
      type: 'boolean',
      description:
        'Seal pending captures, emit I/U/D repair ops for every row of each suspect table in a ' +
        'repair frame, seal them, verify (clean rescan, row counter set to the count) and clear the ' +
        'suspect mark. Opens the store like any cleo command, so pending migrations are applied',
    },
    'delete-missing': {
      type: 'string',
      description:
        'With --repair: record the deletion of missing rows that nothing else holds, because they were never ' +
        'sent. Takes their exact number (onlyHere in the report); another number deletes nothing. A row that ' +
        'the stream or another device holds, or that has a secret, is refused: `cleo cloud sync` brings back ' +
        'what it can, and a row you do not want is then deleted like any other',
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
        fix: "Run 'cleo doctor sync-journal --scope project' or 'cleo doctor sync-journal --scope global'.",
      });
      process.exitCode = 6;
      return;
    }
    const missing = args['delete-missing'] as string | undefined;
    if (missing !== undefined && (args.repair !== true || !/^[1-9]\d*$/.test(missing))) {
      cliError(
        `--delete-missing takes the number of missing rows and needs --repair (received: ${missing})`,
        'E_INVALID_INPUT',
        {
          fix: "Run 'cleo doctor sync-journal' to see which rows are missing and how many.",
        },
      );
      process.exitCode = 6;
      return;
    }
    // The global store needs no project: never resolve one for it (T15146).
    const root = scope === 'global' ? undefined : getProjectRoot();
    const result = await runSyncRepair(root, {
      repair: args.repair === true,
      scope,
      ...(missing !== undefined ? { deleteMissing: Number(missing) } : {}),
    });
    cliOutput(result, { command: 'doctor', operation: 'doctor.sync-journal.run' });
    if (args.repair === true && (result.report.refused !== null || result.suspect.length > 0)) {
      process.exitCode = 1;
    }
  },
});
