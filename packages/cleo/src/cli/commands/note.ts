/**
 * CLI `cleo note <taskId> "<text>"` — append a note to a task.
 *
 * Agents guess `cleo note` before they find `cleo update --note` (T15044).
 * This is that alias: it dispatches the same `tasks.update` operation with
 * only `notes` set, so the note is stored exactly as `update --note` stores it.
 *
 * @task T15044
 */

import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { dispatchFromCli, maybeEmitDescribe } from '../../dispatch/adapters/cli.js';
import { defineCommand } from '../lib/define-cli-command.js';
import { cliError } from '../renderers/index.js';
import { strayArguments, strayArgumentsMessage } from '../repeated-flags.js';

/** The quoted form every refusal names. */
const NOTE_USAGE = 'cleo note <taskId> "<text>"';

/**
 * `cleo note <taskId> "<text>"` — alias of `cleo update <taskId> --note "<text>"`.
 *
 * @task T15044
 */
export const noteCommand = defineCommand({
  meta: {
    name: 'note',
    description:
      'Append a note to a task: cleo note <taskId> "<text>". Alias of cleo update <taskId> --note "<text>"; read notes with cleo show <taskId> --full or cleo focus <taskId>.',
  },
  args: {
    taskId: {
      type: 'positional',
      description: 'Task ID to add the note to',
      required: true,
    },
    // Checked in run(), not by citty: `--describe` supplies one sentinel
    // positional only, and must not be refused for a missing note.
    text: {
      type: 'positional',
      description: 'Note text (quote it)',
      required: false,
    },
  },
  async run({ args }) {
    // `cleo note --describe` prints tasks.update's I/O schema, as update --describe does.
    if (maybeEmitDescribe('mutate', 'tasks', 'update', { command: 'note' })) return;

    // An unquoted note (cleo note T1 found the bug) would keep only its first word.
    const stray = strayArguments(args, 2);
    const text = typeof args.text === 'string' ? args.text : '';
    if (stray.length > 0 || text.trim().length === 0) {
      cliError(
        stray.length > 0
          ? strayArgumentsMessage('note', stray, 'Quote the note as one argument.')
          : 'cleo note needs the note text.',
        ExitCode.VALIDATION_ERROR,
        { name: 'E_VALIDATION_FAILED', fix: `Quote the whole note: ${NOTE_USAGE}` },
        { operation: 'tasks.update' },
      );
      process.exit(ExitCode.VALIDATION_ERROR);
      return;
    }

    await dispatchFromCli(
      'mutate',
      'tasks',
      'update',
      { taskId: args.taskId, notes: text },
      { command: 'note' },
    );
  },
});
