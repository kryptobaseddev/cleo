/**
 * `cleo resume` (T14919): the whole project board in one call. A fresh agent
 * that knows only the project path gets every open task grouped by state
 * class (active, paused, waiting-on-owner, blocked, ready, proposed) with its
 * last evidence, branch or PR head, blocking dependency and waiting-on flag;
 * whole-store counts and epic rollups; the merge queue with heads, review and
 * CI state; owner questions; background jobs to restart; agents to respawn;
 * and the `cleo orchestrate spawn` commands that continue the work. Before it
 * reads, it closes orphaned sessions with a derived continuation, continues
 * the caller's crashed session (same harness and worktree) and releases
 * claims of agents offline past the threshold (T14996).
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
      description: 'Tasks per page, 1 to 500 (default 50)',
    },
    cursor: {
      type: 'string',
      description: 'The nextCursor of the previous page (data.tasks.coverage.nextCursor)',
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
    const board = await computeResumeBoard(getProjectRoot(), {
      ...(state !== undefined ? { state: state as ResumeStateClass } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(cursor !== undefined ? { cursor } : {}),
      prs: !negatedFlag(args, 'prs'),
      // T14996: close orphaned sessions and settle dangling claims before reading.
      reconcile: true,
    });
    cliOutput(board, { command: 'resume', operation: 'session.resume' });
  },
});
