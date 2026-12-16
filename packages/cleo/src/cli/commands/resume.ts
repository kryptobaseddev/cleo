/**
 * `cleo resume` (T14919): the whole project board in one call. A fresh agent
 * that knows only the project path gets every open task grouped by state
 * class (active, paused, waiting-on-owner, blocked, ready, proposed) with its
 * last evidence, branch or PR head, blocking dependency and waiting-on flag;
 * whole-store counts and epic rollups; the merge queue with heads, review and
 * CI state; owner questions; background jobs to restart; agents to respawn;
 * and the `cleo orchestrate spawn` commands that continue the work.
 *
 * Thin glue over `@cleocode/core/sessions/resume-board.js`.
 *
 * @task T14919
 */

import type { ResumeStateClass } from '@cleocode/contracts';
import { defineCommand } from '../lib/define-cli-command.js';
import { negatedFlag } from '../lib/negated-flag.js';
import { cliError, cliOutput } from '../renderers/index.js';

const STATES: readonly ResumeStateClass[] = [
  'active',
  'paused',
  'waiting-on-owner',
  'blocked',
  'ready',
  'proposed',
];

/** `cleo resume` root command. */
export const resumeCommand = defineCommand({
  meta: {
    name: 'resume',
    description:
      'Whole project board: every open task by state with evidence, branch/PR head and blockers; ' +
      'merge queue, owner questions, jobs and agents to respawn, with spawn commands',
  },
  args: {
    state: {
      type: 'string',
      description: `Only one state class: ${STATES.join(', ')}`,
    },
    limit: {
      type: 'string',
      description: 'Tasks and Git rows per page, 1 to 500 (default 50)',
    },
    cursor: {
      type: 'string',
      description:
        'The nextCursor of the previous page (data.tasks.coverage.nextCursor); pages tasks only, Git rows stay on their first page unless --git-cursor is given',
    },
    'git-cursor': {
      type: 'string',
      description: 'Page Git rows independently with data.git.coverage.nextCursor',
    },
    'no-prs': {
      type: 'boolean',
      description: 'Skip the GitHub merge-queue read (offline)',
    },
  },
  async run({ args }) {
    const state = args.state as string | undefined;
    const limit = args.limit === undefined ? undefined : Number(args.limit);
    const cursor = args.cursor as string | undefined;
    const gitCursor = args['git-cursor'] as string | undefined;
    const badNumber =
      limit !== undefined && !(Number.isInteger(limit) && limit >= 1 && limit <= 500);
    if ((state !== undefined && !STATES.includes(state as ResumeStateClass)) || badNumber) {
      cliError(
        `--state must be one of ${STATES.join(', ')}; --limit a whole number from 1 to 500`,
        6,
        { name: 'E_VALIDATION', fix: `cleo resume --state ready --limit 20` },
      );
      process.exitCode = 6;
      return;
    }
    const { getProjectRoot } = await import('@cleocode/core/paths.js');
    const { computeResumeBoard } = await import('@cleocode/core/sessions/resume-board.js');
    // This root command calls core directly, bypassing dispatch middleware: apply its
    // policy here. Truncate mode drops trailing sections and marks the page (_truncated,
    // _truncatedFields, meta._budgetEnforcement). Task rows are never dropped, so a page
    // that cannot fit is served smaller, with its own nextCursor, never refused.
    const { enforceBudget, BUDGET_EXCEEDED_CODE } = await import('../../dispatch/lib/budget.js');
    const { RESUME_BUDGET_POLICY, RESUME_BOARD_OPERATION } = await import(
      '../../dispatch/lib/budget-ceilings.js'
    );
    const read = async (pageLimit: number | undefined) =>
      enforceBudget(
        {
          data: await computeResumeBoard(getProjectRoot(), {
            ...(state !== undefined ? { state: state as ResumeStateClass } : {}),
            ...(pageLimit !== undefined ? { limit: pageLimit } : {}),
            ...(cursor !== undefined ? { cursor } : {}),
            ...(gitCursor !== undefined ? { gitCursor } : {}),
            prs: !negatedFlag(args, 'prs'),
          }),
        },
        RESUME_BUDGET_POLICY,
      );
    let served = limit;
    let result = await read(served);
    while (result.exceeded && served !== 1) {
      served = Math.max(1, Math.floor((served ?? 50) / 2));
      result = await read(served);
    }
    const meta = result.response['meta'] as Record<string, unknown>;
    if (result.exceeded) {
      cliError('Even a one-row resume page exceeds its token budget', 6, {
        name: BUDGET_EXCEEDED_CODE,
        fix: 'cleo resume --state ready --limit 1 --no-prs',
      });
      process.exitCode = 6;
      return;
    }
    cliOutput(result.response['data'], {
      command: 'resume',
      operation: RESUME_BOARD_OPERATION,
      extensions: {
        _budgetEnforcement: {
          ...(meta['_budgetEnforcement'] as Record<string, unknown>),
          ...(served !== limit ? { pageLimit: { requested: limit ?? 50, served } } : {}),
        },
      },
    });
  },
});
