/**
 * CLI `cleo note <taskId> "<text>"` — append a note to a task.
 *
 * Agents guess `cleo note` before they find `cleo update --note` (T15044).
 * This is that alias: it dispatches the same `tasks.update` operation with
 * only `notes` set, so the note is stored exactly as `update --note` stores it.
 *
 * @task T15044
 */

import { dispatchFromCli } from '../../dispatch/adapters/cli.js';
import { defineCommand } from '../lib/define-cli-command.js';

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
    text: {
      type: 'positional',
      description: 'Note text (quote it)',
      required: true,
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'mutate',
      'tasks',
      'update',
      { taskId: args.taskId, notes: args.text },
      { command: 'note' },
    );
  },
});
