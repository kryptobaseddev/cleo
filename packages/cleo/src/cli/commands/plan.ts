/**
 * `cleo plan`: the plans of a project, their state and who works on them (T16617).
 *
 *   cleo plan                              every open plan
 *   cleo plan <task, slug or words>        the plan that matches, or those that do
 *   cleo plan save [<plan> --base <version>] < plan.md   keep a plan with its task and links
 *   cleo plan start <plan>                 draft its goal, or show the one it has (T16618)
 *   cleo plan join|leave|handoff|done <plan> [--step AC2] [--text "..."]
 *
 * Thin glue over `@cleocode/core/plan/*`. The list of work to pick up next is `cleo next --all`.
 *
 * @task T16617
 */

import type { EngineResult, PlanEvent } from '@cleocode/contracts';
import { engineSuccess } from '@cleocode/contracts/engine-result.js';
import type { AddDoc } from '@cleocode/core/plan/save.js';
import { dispatchFromCli, dispatchRaw } from '../../dispatch/adapters/cli.js';
import { defineCommand } from '../lib/define-cli-command.js';
import { cliError, cliOutput } from '../renderers/index.js';

const ACTS: ReadonlyMap<string, Exclude<PlanEvent, 'saved'>> = new Map([
  ['join', 'joined'],
  ['leave', 'left'],
  ['handoff', 'handed over'],
  ['done', 'done'],
]);

const SAVE_FLAGS = ['task', 'parent', 'base', 'owner'] as const;
const ACT_FLAGS = ['step', 'text'] as const;

function refuse(message: string, code: number, name: string, fix: string): void {
  // @sync-invariant none:input-shape nothing was written
  cliError(message, code, { name, fix });
  process.exitCode = code;
}

function answer<T>(result: EngineResult<T>, operation: string): void {
  if (result.success) {
    cliOutput(result.data, { command: 'plan', operation });
    return;
  }
  const { message, code, fix, details, exitCode } = result.error;
  // @sync-invariant none:input-shape passes on a refusal of core
  cliError(message, code, { fix, details });
  process.exitCode = exitCode ?? 1;
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

/** `cleo plan` root command. */
export const planCommand = defineCommand({
  meta: {
    name: 'plan',
    description:
      'Show the plans of this project with state, progress, people and next step; open one by task, slug or words; save one from stdin (plan save); make its goal (plan start); work on one together (plan join|leave|handoff|done). What to work on next is: cleo next --all',
  },
  args: {
    query: {
      type: 'positional',
      required: false,
      description:
        'A task id, a slug or plain words. Or save, start, join, leave, handoff or done, then the plan. Omit it to list every open plan. Save reads Markdown from stdin and adds each step the task lacks as a criterion, also one taken off before',
    },
    step: {
      type: 'string',
      description: 'With join, leave, handoff, done: the step, AC2 or a child task id',
    },
    text: {
      type: 'string',
      description: 'With join, leave, handoff, done: what was done and what is open',
    },
    task: { type: 'string', description: 'With save: the task a new plan belongs to' },
    parent: { type: 'string', description: 'With save: the epic for the task of a new plan' },
    base: {
      type: 'string',
      description: 'With save of another text: the version you read, as cleo plan shows it',
    },
    owner: {
      type: 'boolean',
      description: 'With save: ask the owner first. No agent starts the plan before the answer',
    },
  },
  async run({ args }) {
    const words = args._.filter((word) => word !== '');
    const [verb = ''] = words;
    const act = ACTS.get(verb);
    const allowed: readonly string[] = verb === 'save' ? SAVE_FLAGS : act ? ACT_FLAGS : [];
    const stray = [...SAVE_FLAGS, ...ACT_FLAGS].find(
      (flag) => args[flag] !== undefined && args[flag] !== false && !allowed.includes(flag),
    );
    if (stray) {
      const use = SAVE_FLAGS.some((flag) => flag === stray) ? 'save' : 'join <plan>';
      refuse(
        `--${stray} does not go with this form`,
        6,
        'E_VALIDATION',
        `cleo plan ${use} --${stray}`,
      );
      return;
    }
    const { getProjectRoot } = await import('@cleocode/core/paths.js');
    const plan = words.slice(1).join(' ');
    if (act || verb === 'start') {
      if (!plan) {
        refuse(`Name the plan: cleo plan ${verb} <plan>`, 6, 'E_VALIDATION', 'cleo plan');
        return;
      }
      if (!act) {
        const { startPlan } = await import('@cleocode/core/plan/start.js');
        answer(await startPlan(getProjectRoot(), plan), 'plan.start');
        return;
      }
      const { actOnPlan } = await import('@cleocode/core/plan/act.js');
      answer(
        await actOnPlan(getProjectRoot(), act, { plan, step: args.step, text: args.text }),
        'plan.act',
      );
      return;
    }
    if (verb === 'save') {
      const { savePlan } = await import('@cleocode/core/plan/save.js');
      const saved = await savePlan(
        getProjectRoot(),
        {
          text: await readStdin(),
          ...(plan && { plan }),
          taskId: args.task,
          parentId: args.parent,
          base: args.base,
          owner: args.owner === true,
        },
        // The docs domain has the one full write path: history, search index and graph.
        async (doc): ReturnType<AddDoc> => {
          const added = await dispatchRaw('mutate', 'docs', 'add', { ...doc, type: 'plan' });
          if (added.success)
            return engineSuccess((added.data ?? {}) as { headVersionUid?: string });
          const { code = 'E_GENERAL', message = 'The document was not added' } = added.error ?? {};
          const fix = added.error?.fix ?? undefined;
          return { success: false, error: { ...added.error, code, message, fix } };
        },
      );
      answer(saved, 'plan.save');
      return;
    }
    const query = (verb === 'show' ? plan : words.join(' ')).trim();
    await dispatchFromCli('query', 'tasks', 'plans', query ? { query } : {}, {
      command: 'plan',
      operation: 'tasks.plans',
    });
  },
});
