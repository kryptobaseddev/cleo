/**
 * `cleo account-task`: tasks that belong to no project (T16053).
 *
 * Works from any directory and always names this scope: a project command never
 * falls back to these tasks. Logic lives in `@cleocode/core/tasks/account-tasks.js`.
 *
 * @task T16053
 */

import type { AccountTask } from '@cleocode/contracts/account-tasks.js';
import { createPage } from '@cleocode/core/pagination';
import { asCleoErrorLike, cleoErrorCodeName } from '../cleo-error-like.js';
import { defineCommand } from '../lib/define-cli-command.js';
import { cliError, cliOutput } from '../renderers/index.js';

const outputArgs = {
  json: { type: 'boolean', description: 'Output as JSON' },
  human: { type: 'boolean', description: 'Force human-readable output' },
  quiet: { type: 'boolean', description: 'Suppress non-essential output' },
} as const;

const idArg = {
  id: {
    type: 'positional',
    description: 'Id of the task, or at least its last six characters',
    required: true,
  },
} as const;

const ifMatchArg = {
  'if-match': {
    type: 'string',
    description: 'The version you read; the command is refused if the task changed since',
  },
} as const;

const core = () => import('@cleocode/core/tasks/account-tasks.js');

/** Run `work` and print a typed refusal as an error envelope. */
async function orRefuse(work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (err) {
    const typed = asCleoErrorLike(err);
    if (!typed) throw err;
    cliError(typed.message, typed.code, {
      name: cleoErrorCodeName(typed),
      fix: typed.fix,
    });
    process.exitCode = typed.code;
  }
}

/** Print one task. */
function printTask(operation: string, task: AccountTask): void {
  cliOutput(
    { task },
    {
      command: 'account-task',
      operation: `account-task.${operation}`,
      message: `${task.ref} [${task.status}] ${task.title}`,
    },
  );
}

const listSubcommand = defineCommand({
  meta: { name: 'list', description: 'List open account tasks, most important first.' },
  args: {
    status: { type: 'string', description: 'pending, active, blocked, done or cancelled' },
    all: { type: 'boolean', description: 'Every task in every status, on one page' },
    limit: { type: 'string', description: 'Tasks per page (default 20; 0 for all)' },
    offset: { type: 'string', description: 'Tasks to skip' },
    ...outputArgs,
  },
  async run({ args }) {
    await orRefuse(async () => {
      const { listAccountTasks } = await core();
      const all = args.all === true;
      const limit = args.limit !== undefined ? Number(args.limit) : all ? 0 : 20;
      const offset = args.offset !== undefined ? Number(args.offset) : 0;
      const data = await listAccountTasks({ status: args.status, all, limit, offset });
      cliOutput(data, {
        command: 'account-task',
        operation: 'account-task.list',
        message: `${data.tasks.length} of ${data.total} account task(s)`,
        page: createPage({ total: data.total, limit: limit || Math.max(1, data.total), offset }),
        enumerateAllFlag: '--all',
      });
    });
  },
});

const showSubcommand = defineCommand({
  meta: { name: 'show', description: 'Show one account task.' },
  args: { ...idArg, ...outputArgs },
  async run({ args }) {
    await orRefuse(async () =>
      printTask('show', await (await core()).showAccountTask(String(args.id))),
    );
  },
});

const addSubcommand = defineCommand({
  meta: { name: 'add', description: 'Create a task that belongs to no project.' },
  args: {
    title: { type: 'positional', description: 'What has to happen', required: true },
    note: { type: 'string', description: 'Details' },
    priority: { type: 'string', description: 'critical, high, medium (default) or low' },
    ...outputArgs,
  },
  async run({ args }) {
    await orRefuse(async () => {
      const { addAccountTask } = await core();
      const { note, priority } = args;
      printTask('add', await addAccountTask({ title: String(args.title), note, priority }));
    });
  },
});

const updateSubcommand = defineCommand({
  meta: { name: 'update', description: 'Change an account task.' },
  args: {
    ...idArg,
    title: { type: 'string', description: 'New title' },
    note: { type: 'string', description: 'New note; an empty text removes it' },
    priority: { type: 'string', description: 'critical, high, medium or low' },
    status: { type: 'string', description: 'pending, active or blocked' },
    ...ifMatchArg,
    ...outputArgs,
  },
  async run({ args }) {
    await orRefuse(async () => {
      const { updateAccountTask } = await core();
      const { title, note, priority, status } = args;
      const expectedVersion = args['if-match'];
      const change = { title, note, priority, status, expectedVersion };
      printTask('update', await updateAccountTask(String(args.id), change));
    });
  },
});

const completeSubcommand = defineCommand({
  meta: { name: 'complete', description: 'Finish an account task with a note or link as proof.' },
  args: {
    ...idArg,
    result: { type: 'string', description: 'Note or link that shows the result', required: true },
    ...ifMatchArg,
    ...outputArgs,
  },
  async run({ args }) {
    await orRefuse(async () => {
      const { completeAccountTask } = await core();
      const input = { outcome: args.result, expectedVersion: args['if-match'] };
      printTask('complete', await completeAccountTask(String(args.id), input));
    });
  },
});

const cancelSubcommand = defineCommand({
  meta: { name: 'cancel', description: 'Cancel an account task.' },
  args: {
    ...idArg,
    reason: { type: 'string', description: 'Why it is not needed', required: true },
    ...ifMatchArg,
    ...outputArgs,
  },
  async run({ args }) {
    await orRefuse(async () => {
      const { cancelAccountTask } = await core();
      const input = { outcome: args.reason, expectedVersion: args['if-match'] };
      printTask('cancel', await cancelAccountTask(String(args.id), input));
    });
  },
});

const reopenSubcommand = defineCommand({
  meta: { name: 'reopen', description: 'Open a finished or cancelled account task again.' },
  args: { ...idArg, ...ifMatchArg, ...outputArgs },
  async run({ args }) {
    await orRefuse(async () => {
      const { reopenAccountTask } = await core();
      const input = { expectedVersion: args['if-match'] };
      printTask('reopen', await reopenAccountTask(String(args.id), input));
    });
  },
});

/**
 * `cleo account-task` command group.
 *
 * @task T16053
 */
export const accountTaskCommand = defineCommand({
  meta: {
    name: 'account-task',
    description:
      'Tasks that belong to no project, on every device of your account (any directory).',
  },
  subCommands: {
    list: listSubcommand,
    show: showSubcommand,
    add: addSubcommand,
    update: updateSubcommand,
    complete: completeSubcommand,
    cancel: cancelSubcommand,
    reopen: reopenSubcommand,
  },
});
