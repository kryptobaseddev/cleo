/**
 * `cleo resume` leads with the typed lead handoff when the project has one
 * (T15646). Otherwise, or with `--board`, it prints the whole project board in
 * one call (T14919). A fresh agent
 * that knows only the project path gets every open task grouped by state
 * class (active, paused, waiting-on-owner, blocked, ready, proposed) with its
 * last evidence, branch or PR head, blocking dependency and waiting-on flag;
 * whole-store counts and epic rollups; the merge queue with heads, review and
 * CI state; owner questions; background jobs to restart; agents to respawn;
 * and the `cleo orchestrate spawn` commands that continue the work. With
 * `--board` or a page option it first closes orphaned sessions with a derived
 * continuation, continues the caller's crashed session (same harness and
 * worktree) and releases claims of agents offline past the threshold (T14996).
 * Bare `cleo resume` only reads: it names crashed sessions, their unfinished
 * tasks and the command that adopts them (T15912).
 *
 * Thin glue over `@cleocode/core/sessions/resume-board.js`.
 *
 * @task T14919
 */

import type { ResumeStateClass } from '@cleocode/contracts';
import type { ResumeGoal } from '@cleocode/contracts/resume.js';
import { allowsCompactProjection } from '../field-context.js';
import { defineCommand } from '../lib/define-cli-command.js';
import { negatedFlag } from '../lib/negated-flag.js';
import { cliError, cliOutput } from '../renderers/index.js';

/**
 * The board's operation id (T14994). `cleo resume` calls core directly and
 * dispatches nothing; `session.resume` is `cleo session resume <id>`.
 */
export const RESUME_BOARD_OPERATION = 'resume.board';

const STATES: readonly ResumeStateClass[] = [
  'active',
  'paused',
  'waiting-on-owner',
  'blocked',
  'ready',
  'proposed',
];

/** What stays above the saved states: a read-only notice, and the goal (in the board's summary). */
const ABOVE_SAVED_STATES = ['notice', 'goal', 'summary'];

/** The board or lead view with the saved states ahead of it (T16577). */
async function withSavedStates(projectRoot: string, view: object): Promise<object> {
  try {
    const { savedStatesForResume } = await import('@cleocode/core/sessions/save-state.js');
    const savedStates = await savedStatesForResume(projectRoot);
    if (!savedStates) return view;
    const above = Object.entries(view).filter(([key]) => ABOVE_SAVED_STATES.includes(key));
    return { ...Object.fromEntries(above), savedStates, ...view };
  } catch (error) {
    // The rest of the board must still come, and it must not look as if nothing was saved.
    const { pushWarning } = await import('@cleocode/lafs/envelope');
    pushWarning({
      code: 'W_SAVED_STATE_UNREAD',
      message: `Saved states could not be read: ${error instanceof Error ? error.message : String(error)}. Run cleo save --list.`,
    });
    return view;
  }
}

/** A goal ended with `cleo goal end` is named on one resume, then no more (T16589). */
async function endsWereShown(goal: ResumeGoal | undefined, startedAt: number): Promise<void> {
  if (!goal || !('line' in goal) || !goal.line?.includes(' ended by ')) return;
  const { getProjectRoot } = await import('@cleocode/core/paths.js');
  const { markEndsShown } = await import('@cleocode/core/goal/end.js');
  await markEndsShown(getProjectRoot(), startedAt);
}

/** `cleo resume` root command. */
export const resumeCommand = defineCommand({
  meta: {
    name: 'resume',
    description:
      "Your last saved state first (cleo save). Then the lead's typed handoff in a few KB when the project has one: next action, holds, blockers, PR, directives and tasks in flight. " +
      'Otherwise, or with --board, the whole project board: every open task by state, merge queue, owner questions, jobs and agents to respawn',
  },
  args: {
    board: {
      type: 'boolean',
      description:
        'Print the whole project board even when a typed lead handoff exists. Implied by --state, --limit, --cursor, --git-cursor, --no-git-page, --compact and --jobs.',
    },
    compact: {
      type: 'boolean',
      description:
        'Share repeated handoff notes, blockers and latest intent using $ref JSON Pointers relative to this board. Omit for inline values. Incompatible with jobs.',
    },
    jobs: {
      type: 'boolean',
      description:
        'Inspect unowned, orphaned and stale jobs only. Read-only, 1 to 50 per page (default 50). Continue with --cursor from data.coverage.nextCursor.',
    },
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
        'Use data.tasks.coverage.nextCursor for tasks or data.epics.coverage.nextCursor for a read-only page of epic rollups only. With --jobs use data.coverage.nextCursor. Use --git-cursor for Git rows.',
    },
    'git-cursor': {
      type: 'string',
      description: 'Page Git rows independently with data.git.coverage.nextCursor',
    },
    'no-git-page': {
      type: 'boolean',
      description:
        'Skip the separate Git page and checkout status probes. Keep task branch evidence.',
    },
    'no-prs': {
      type: 'boolean',
      description: 'Skip the GitHub merge-queue read (offline)',
    },
    'no-mbx': {
      type: 'boolean',
      description: 'Skip the AgentMBX thread read for task intent (T14997)',
    },
  },
  async run({ args }) {
    const startedAt = Date.now();
    const state = args.state as string | undefined;
    const limit = args.limit === undefined ? undefined : Number(args.limit);
    const cursor = args.cursor as string | undefined;
    const gitCursor = args['git-cursor'] as string | undefined;
    const skipGitPage = negatedFlag(args, 'git-page');
    if (args.jobs && args['git-page'] === true) {
      cliError('--git-page cannot be used with --jobs', 6, {
        name: 'E_VALIDATION',
        fix: 'cleo resume --jobs',
      });
      process.exitCode = 6;
      return;
    }
    if (skipGitPage && gitCursor !== undefined) {
      cliError('--git-cursor cannot be used with --no-git-page', 6, {
        name: 'E_VALIDATION',
        fix: 'Omit --no-git-page to continue the Git page.',
      });
      process.exitCode = 6;
      return;
    }
    const { getProjectRoot } = await import('@cleocode/core/paths.js');
    const { computeFittedResumeBoard, readResumeEpicPage, readResumeJobs, ResumeCursorStaleError } =
      await import('@cleocode/core/sessions/resume-board.js');
    if (args.jobs && args.compact) {
      cliError('--compact cannot be used with --jobs', 6, {
        name: 'E_VALIDATION',
        fix: 'cleo resume --jobs',
      });
      process.exitCode = 6;
      return;
    }
    if (args.jobs) {
      const page = await readResumeJobs(getProjectRoot(), {
        state: state as ResumeStateClass | undefined,
        limit,
        cursor,
        gitCursor,
        prs: args.prs === true,
        mbx: args.mbx === true,
      });
      if ('error' in page) {
        cliError(page.error, 6, { name: 'E_VALIDATION', fix: 'cleo resume --jobs --limit 10' });
        process.exitCode = 6;
        return;
      }
      cliOutput(page, { command: 'resume', operation: RESUME_BOARD_OPERATION });
      return;
    }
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
    if (cursor?.startsWith('epics.')) {
      const page = await readResumeEpicPage(getProjectRoot(), {
        cursor,
        state,
        gitCursor,
        prs: args.prs === true,
        mbx: args.mbx === true,
        gitPage: args['git-page'] === true,
      });
      if (!page.success) {
        cliError(page.error.message, 6, { name: page.error.code, fix: page.error.fix });
        process.exitCode = 6;
        return;
      }
      cliOutput(page.data, { command: 'resume', operation: RESUME_BOARD_OPERATION });
      return;
    }
    // A bare `cleo resume` leads with the typed handoff (T15646), read-only while another live
    // session holds the lead seat. Any board option asks for the board.
    const wantsBoard =
      args.board === true ||
      args.compact === true ||
      args['git-page'] === true ||
      skipGitPage ||
      [state, limit, cursor, gitCursor].some((option) => option !== undefined);
    // Counted after the board's own reads: a large store blocks this process, and Git's time
    // would run out before its answer is read (T16024).
    const { warnUnsavedWork } = await import('@cleocode/core/sessions/lead-checkpoint.js');
    if (!wantsBoard) {
      const { computeLeadContinuity } = await import('@cleocode/core/sessions/resume-board.js');
      const view = await computeLeadContinuity(getProjectRoot(), {
        prs: !negatedFlag(args, 'prs'),
        mbx: !negatedFlag(args, 'mbx'),
      });
      if (view) {
        await warnUnsavedWork(getProjectRoot());
        cliOutput(await withSavedStates(getProjectRoot(), view), {
          command: 'resume',
          operation: RESUME_BOARD_OPERATION,
        });
        await endsWereShown(view.goal, startedAt);
        return;
      }
    }
    // This root command calls core directly, bypassing dispatch middleware, so it fits
    // its own ceiling. Never import dispatch/lib here: sharing those modules with the
    // dispatcher splits them into chunks every dispatched command loads (gate 39).
    // Truncate mode withholds trailing sections and names them; task rows are never
    // withheld, so a page that cannot fit is served smaller, with its own nextCursor.
    // Recovery and source reads happen once; smaller pages use the same snapshot.
    const result = await computeFittedResumeBoard(getProjectRoot(), {
      ...(state !== undefined ? { state: state as ResumeStateClass } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(cursor !== undefined ? { cursor } : {}),
      ...(gitCursor !== undefined ? { gitCursor } : {}),
      ...(skipGitPage ? { gitPage: false } : {}),
      prs: !negatedFlag(args, 'prs'),
      mbx: !negatedFlag(args, 'mbx'),
      // T15912: bare `cleo resume` only reads. It names crashed sessions and how to adopt them.
      reconcile: wantsBoard,
    }).catch((error: unknown) => {
      if (!(error instanceof ResumeCursorStaleError)) throw error;
      cliError(error.message, 6, { name: error.code, fix: error.restartFix(!!args.compact) });
      process.exitCode = 6;
    });
    if (!result) return;
    await warnUnsavedWork(getProjectRoot());
    const served = result.board.tasks?.coverage.limit;
    if (!result.withinBudget) {
      cliError('Even a one-row resume page exceeds its token budget', 6, {
        name: 'E_MVI_BUDGET_EXCEEDED',
        fix: 'cleo resume --state ready --limit 1 --no-prs',
      });
      process.exitCode = 6;
      return;
    }
    const compact = args.compact && allowsCompactProjection();
    const { board, ...budget } = compact
      ? (await import('@cleocode/core/dispatch/mvi-projection')).compactResumeBoard(result)
      : result;
    const firstPage = cursor === undefined && gitCursor === undefined;
    cliOutput(firstPage ? await withSavedStates(getProjectRoot(), board) : board, {
      command: 'resume',
      operation: RESUME_BOARD_OPERATION,
      extensions: {
        _budgetEnforcement: {
          ...budget,
          mode: 'truncate',
          ...(served !== (limit ?? 50) ? { pageLimit: { requested: limit ?? 50, served } } : {}),
        },
      },
    });
    await endsWereShown(board.summary?.goal, startedAt);
  },
});
