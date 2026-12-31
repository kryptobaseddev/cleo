/**
 * `cleo save`: one command keeps the whole present state of any agent (T16577).
 *
 * Thin glue over `@cleocode/core/sessions/save-state.js`. It calls core directly, so no session
 * is asked for and nothing is refused for its form.
 *
 * @task T16577
 */

import { defineCommand } from '../lib/define-cli-command.js';
import { cliError, cliOutput } from '../renderers/index.js';

/** Whole stdin, or nothing at a terminal. */
async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

function refuse(message: string, code: number, name: string, fix: string): void {
  // @sync-invariant none:input-shape nothing was written
  cliError(message, code, { name, fix });
  process.exitCode = code;
}

/** `cleo save` root command. */
export const saveCommand = defineCommand({
  meta: {
    name: 'save',
    description:
      'Save your whole present state in one step: what runs, what is next, what binds you. Any text, no session needed. The next save replaces it and keeps the history',
  },
  args: {
    text: {
      type: 'positional',
      required: false,
      description:
        'The state, in any form. Omit it or give - to read stdin. A JSON object {"text","task","parts":[{"project","text","task"}]} also puts parts into other projects',
    },
    task: { type: 'string', description: 'Task the state is mainly about' },
    agent: {
      type: 'string',
      description: 'Who saves (default: CLEO_AGENT_ID, then the bound session)',
    },
    evidence: {
      type: 'string',
      description:
        'Print the folder for private texts and for evidence of this task that is no text, and make it when missing. It outlasts restarts and never leaves this computer. Any other text goes on the task with cleo docs add, which is synced',
    },
    show: { type: 'string', description: 'Print one saved state whole, by its id' },
    list: {
      type: 'boolean',
      description:
        'List current states, newest first, with file copies listed separately. Filter by agent with --agent. With --task only states for that primary task, no copies',
    },
    history: { type: 'boolean', description: 'With --list, the replaced ones too' },
    forget: {
      type: 'string',
      description:
        'Remove one copy of a file the side-file hook kept, by its id. Shows it first; add --yes to remove it. Never a state saved with this command',
    },
    'forget-folder': {
      type: 'string',
      description:
        'Remove every copy of files below this folder. Shows them first; add --yes to remove them',
    },
    yes: {
      type: 'boolean',
      description: 'With --forget or --forget-folder: remove, not only show',
    },
  },
  async run({ args }) {
    const { getProjectRoot } = await import('@cleocode/core/paths.js');
    const core = await import('@cleocode/core/sessions/save-state.js');
    const project = getProjectRoot();
    const out = { command: 'save', operation: 'state.save' };
    if (args.evidence !== undefined) {
      const { taskExists } = await import('@cleocode/core/tasks/show.js');
      const known = await taskExists(project, args.evidence);
      if (!known.success || !known.data.exists) {
        refuse(
          `No task ${JSON.stringify(args.evidence)} in this project; no folder was made`,
          4,
          'E_NOT_FOUND',
          'cleo find "<words of the task>" --all',
        );
        return;
      }
      const { evidenceDir } = await import('@cleocode/core/paths.js');
      const path = evidenceDir(project, args.evidence);
      cliOutput({ taskId: args.evidence, path }, { ...out, message: path });
      return;
    }
    if (args.show !== undefined) {
      const state = await core.readSavedState(project, args.show);
      if (state) cliOutput(state, out);
      else
        refuse(
          `No single saved state ${args.show} in this project`,
          4,
          'E_NOT_FOUND',
          'cleo save --list --history',
        );
      return;
    }
    const folder = args['forget-folder'];
    if (args.forget !== undefined || folder !== undefined) {
      if (!(args.forget || folder) || (args.forget && folder)) {
        refuse(
          'Name one copy or one folder. Nothing was removed.',
          6,
          'E_VALIDATION',
          'cleo save --list',
        );
        return;
      }
      const { whoSwitches } = await import('@cleocode/core/harness/side-file-setting.js');
      const { resolve } = await import('node:path');
      const { copies, removed, logCleared } = await core.forgetCopies(
        project,
        folder ? { folder: resolve(folder) } : { id: args.forget ?? '' },
        { apply: args.yes, who: args.agent ?? whoSwitches(process.env) },
      );
      cliOutput(
        { count: copies.length, removed, ...(removed && { logCleared }), copies },
        {
          ...out,
          message: !removed
            ? `${copies.length} copies found, none removed.${copies.length ? ' Repeat with --yes to remove them.' : ''}`
            : `Removed ${copies.length} copies from this project. Snapshots and backups made before still hold them.${logCleared ? '' : ' Another process has the store open, so their text can still be in the log file beside it (cleo.db-wal) until the last one closes it.'}`,
        },
      );
      return;
    }
    if (args.list || args.history) {
      const { states, copies } = await core.listSaves(project, {
        agent: args.agent,
        taskId: args.task,
        history: args.history,
      });
      const { copyLine } = await import('@cleocode/core/sessions/saved-copies.js');
      cliOutput(
        {
          count: states.length,
          states: states.map(({ text, links: _links, parts: _parts, ...state }) => ({
            ...state,
            text: core.firstLineOf(text),
            read: core.savedStateRead(state.id),
          })),
          // Files the side-file hook kept, apart from what agents saved themselves.
          copies: { count: copies.length, files: copies.map(copyLine) },
        },
        out,
      );
      return;
    }
    // Words after the text would be lost while the answer says saved.
    const stray = args._[0] === args.text ? args._.slice(1) : args._;
    if (stray.length) {
      refuse(
        `Nothing was saved: ${stray.length} more argument(s) after the text, from ${JSON.stringify(stray[0])}`,
        6,
        'E_VALIDATION',
        'Put the whole text in quotes, or pipe it: cleo save - < file',
      );
      return;
    }
    const typed = args.text === '-' ? undefined : args.text;
    const input = core.parseSaveInput(typed ?? (await readStdin()));
    if (!input.text.trim() && !input.parts?.length) {
      refuse(
        'There is no text to save',
        6,
        'E_VALIDATION',
        'cleo save "<what runs, what is next, what binds you>"',
      );
      return;
    }
    const saved = await core.saveState({
      ...input,
      project,
      agent: args.agent,
      task: args.task ?? input.task,
    });
    cliOutput(saved, {
      ...out,
      message: `Saved the state of ${saved.agent}. Read it with: ${saved.read}`,
    });
  },
});
