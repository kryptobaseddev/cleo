/**
 * `cleo ask` — park a task on an owner question and continue (T14302).
 *
 * - `cleo ask <taskId> --request '<json>'`: store the question
 *   (`{question, options[{label,description}], recommended}`, the
 *   `hitl.request` shape) as a proposed D-record and block the task with the
 *   `owner-decision` label; `cleo next` then skips it.
 * - `cleo ask answer <decisionId> --option <label>`: store the owner's answer
 *   and return the task to pending. From an agent that relayed the answer, add
 *   `--via ask-tool`, or `--via mbx-owner --source <message id>` (D11232).
 * - `cleo ask show <decisionId>`: read a question, its answer and how the
 *   answer arrived (T15597).
 *
 * `answer` and `show` are positional verbs, not citty sub-commands: a task id must also
 * work in that position. Thin glue over `@cleocode/core/tasks/owner-ask.js`.
 *
 * @task T14302
 */

import { getProjectRoot } from '@cleocode/core/paths.js';
import {
  answerOwner,
  askDetachedOwner,
  askOwner,
  type OwnerAnswerVia,
  type OwnerQuestionRequest,
  prepareOwnerQuestionRelay,
  showOwnerQuestion,
} from '@cleocode/core/tasks/owner-ask.js';
import { defineCommand } from '../lib/define-cli-command.js';
import { cliError, cliOutput } from '../renderers/index.js';

/** Refuse invalid input with E_VALIDATION (exit 6). */
function invalid(message: string): void {
  cliError(message, 6, { name: 'E_VALIDATION' });
  process.exitCode = 6;
}

/** The relay channels `--via` accepts. */
const VIAS: readonly OwnerAnswerVia[] = ['ask-tool', 'mbx-owner'];

/** Whether `raw` names a relay channel. */
function isVia(raw: string): raw is OwnerAnswerVia {
  return (VIAS as readonly string[]).includes(raw);
}

/** The `--request` JSON as a question, or null when it is not an object. */
function parseRequest(raw: string): OwnerQuestionRequest | null {
  try {
    const parsed: OwnerQuestionRequest = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.options)
      ? parsed
      : null;
  } catch {
    return null;
  }
}

/** `cleo ask` root command. */
export const askCommand = defineCommand({
  meta: {
    name: 'ask',
    description:
      'Park a task on an owner question and continue (ask <taskId> --request; verified detached lead: ask request <taskId> --request), ' +
      'record the owner answer and resume it (ask answer <decisionId> --option), ' +
      'prepare its detached signed receipt (ask relay <decisionId>), or read the question (ask show <decisionId>)',
  },
  args: {
    target: {
      type: 'positional',
      description: 'Task id to park, or `request`, `answer`, `relay`, or `show`',
      required: true,
    },
    decision: {
      type: 'positional',
      description: 'With `request`: task id; with `answer`, `relay`, or `show`: question id',
      required: false,
    },
    request: {
      type: 'string',
      description:
        'The question as JSON: {"question","options":[{"label","description"}],"recommended"} (2-4 options)',
    },
    option: { type: 'string', description: 'With `answer`: the chosen option label' },
    note: { type: 'string', description: 'With `answer`: an owner note kept with the answer' },
    via: {
      type: 'string',
      description:
        'With `answer` from an agent: ask-tool (relayed from your ask tool) or mbx-owner (the exact signed owner-question receipt)',
    },
    source: { type: 'string', description: 'With `--via mbx-owner`: the mbx message id' },
  },
  async run({ args }) {
    const target = String(args.target);
    if (target === 'request') {
      if (
        typeof args.decision !== 'string' ||
        typeof args.request !== 'string' ||
        args.request.length > 16000
      )
        return invalid('cleo ask request needs <taskId> and a bounded --request JSON object');
      const request = parseRequest(args.request);
      if (request === null) return invalid('cleo ask request needs a JSON question');
      cliOutput(await askDetachedOwner(getProjectRoot(), args.decision, request), {
        command: 'ask',
        operation: 'ask.request',
      });
      return;
    }
    if (target === 'relay') {
      if (typeof args.decision !== 'string') return invalid('cleo ask relay needs <decisionId>');
      cliOutput(await prepareOwnerQuestionRelay(getProjectRoot(), args.decision), {
        command: 'ask',
        operation: 'ask.relay',
      });
      return;
    }
    if (target === 'show') {
      if (typeof args.decision !== 'string') return invalid('cleo ask show needs <decisionId>');
      cliOutput(await showOwnerQuestion(getProjectRoot(), args.decision), {
        command: 'ask',
        operation: 'ask.show',
      });
      return;
    }
    if (target !== 'answer') {
      const request = parseRequest(String(args.request ?? ''));
      if (request === null) return invalid('cleo ask <taskId> needs --request <json question>');
      cliOutput(await askOwner(getProjectRoot(), target, request), {
        command: 'ask',
        operation: 'ask.request',
      });
      return;
    }
    if (typeof args.decision !== 'string' || typeof args.option !== 'string') {
      return invalid('cleo ask answer needs <decisionId> and --option <label>');
    }
    const via = args.via === undefined ? undefined : String(args.via);
    if (via !== undefined && !isVia(via)) return invalid(`--via is ${VIAS.join(' or ')}`);
    const answered = await answerOwner(getProjectRoot(), {
      decisionId: args.decision,
      option: args.option,
      ...(typeof args.note === 'string' ? { note: args.note } : {}),
      ...(via !== undefined ? { via } : {}),
      ...(typeof args.source === 'string' ? { source: args.source } : {}),
    });
    cliOutput(answered, { command: 'ask', operation: 'ask.answer' });
  },
});
