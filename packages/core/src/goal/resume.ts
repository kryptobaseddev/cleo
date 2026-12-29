/**
 * `cleo goal resume`: continue an open goal in the calling session (T16589).
 *
 * The goal is used where its files are, from anywhere in the project. Only when
 * they are gone does the stored copy come back, into the main checkout. The runtime
 * then binds the run to this session, before any turn can drive it.
 *
 * @module @cleocode/core/goal/resume
 * @task T16589
 */

import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import {
  type EngineResult,
  engineError,
  engineSuccess,
} from '@cleocode/contracts/engine-result.js';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { restoreGoal } from './copy.js';
import { copyGoalsNow } from './copy-stamp.js';
import { openGoals } from './current.js';
import { type GoalTakeover, takeoverGoal } from './runtime.js';

/** What {@link resumeGoal} did. */
export interface GoalResumeResult {
  /** The goal's folder. */
  readonly dir: string;
  /** Whether its files came back from the store. */
  readonly restored: boolean;
  /** Files the stored copy never held, when it was restored. */
  readonly notStored: readonly { readonly path: string; readonly bytes: number }[];
  /** The runtime's hand-over: old and new holder, open criteria and the next step. */
  readonly handover: Extract<GoalTakeover, { ok: true }>;
  /** What the store does not hold of the goal now, when anything. */
  readonly gap?: string;
}

/**
 * Continue an open goal in the calling harness session.
 *
 * @param projectRoot - Directory the caller works in.
 * @param options - The goal (default: the only open one), and the session it is taken from.
 * @returns The hand-over, or why nothing was taken over.
 */
export async function resumeGoal(
  projectRoot: string,
  options: { readonly slug?: string; readonly from?: string } = {},
): Promise<EngineResult<GoalResumeResult>> {
  const root = realpathSync(projectRoot);
  const { slug, from } = options;
  // A goal of the harness itself goes on in its own session only.
  const named = (await openGoals(root)).filter(
    (goal) => !goal.inHarness && (!slug || goal.slug === slug),
  );
  // Two checkouts can each drive a run of the same goal: the caller's own one is meant.
  const own = slug ? named.filter((goal) => goal.root === root) : [];
  const open = own.length > 0 ? own : named;
  const [goal] = open;
  if (!goal) {
    // @sync-invariant none:input-shape no such open goal; nothing is written
    return engineError('E_NOT_FOUND', slug ? `No open goal ${slug}` : 'No open goal here', {
      exitCode: ExitCode.NOT_FOUND,
      fix: 'cleo goal status --open',
    });
  }
  if (open.length > 1) {
    // @sync-invariant none:input-shape the caller names one goal; nothing is written
    return engineError(
      'E_GOAL_AMBIGUOUS',
      `Several goals are open: ${open.map((each) => `${each.slug} in ${each.root}`).join(', ')}`,
      {
        exitCode: ExitCode.VALIDATION_ERROR,
        fix: 'Name one: cleo goal resume <slug>. For the same name in two checkouts, run it in the right one.',
      },
    );
  }
  const folder = join(goal.root, goal.dir);
  const { storedRevision } = goal;
  const refusal =
    goal.files === 'unreadable'
      ? `${folder}/run.json cannot be read; the store still holds revision ${storedRevision}`
      : goal.files === 'behind'
        ? `the store holds revision ${storedRevision} of ${goal.slug}, but ${folder} is at ${goal.diskRevision}`
        : null;
  if (goal.files === 'not-here') {
    // @sync-invariant none:local-only the bytes never reached this device; nothing is written
    return engineError(
      'E_GOAL_FILES_NOT_HERE',
      `Nothing was taken over: this store has the text of ${goal.slug} but not its files`,
      {
        exitCode: ExitCode.VALIDATION_ERROR,
        fix: `Continue on the device that has ${folder}, or restore a backup taken there: cleo restore backup --help`,
      },
    );
  }
  if (refusal) {
    // @sync-invariant none:local-only the files on this device are behind the store; nothing is written
    return engineError('E_GOAL_FOLDER_BEHIND', `Nothing was taken over: ${refusal}`, {
      exitCode: ExitCode.VALIDATION_ERROR,
      fix: `Look for a newer copy of the goal in another checkout. If there is none, move ${folder} aside and run cleo goal resume ${goal.slug} again: the stored copy comes back.`,
    });
  }
  const restored = goal.files ? await restoreGoal(`${goal.slug}:${goal.runId}`, root) : null;
  if (restored && !restored.success) return restored;
  const at = restored?.data.root ?? goal.root;
  const taken = takeoverGoal(root, at, goal.slug, from);
  if (!taken.success) return taken;
  const gap = await copyGoalsNow(at);
  return engineSuccess({
    dir: join(at, goal.dir),
    restored: restored !== null,
    notStored: restored?.data.notStored ?? [],
    handover: taken.data,
    ...(gap && { gap }),
  });
}
