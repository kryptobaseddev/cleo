/**
 * `cleo goal resume`: continue an open goal in the calling session (T16589).
 *
 * The goal is used where its files are, and only from there: a session's turns are
 * looked up in the checkout it works in. Only when the files are gone does the stored
 * copy come back, into the main checkout. The runtime then binds the run to this
 * session, before any turn can drive it. CLEO never chooses between two checkouts.
 *
 * @module @cleocode/core/goal/resume
 * @task T16589
 */

import { realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  type EngineResult,
  engineError,
  engineSuccess,
} from '@cleocode/contracts/engine-result.js';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { shellQuote } from '../lib/shell-quote.js';
import { resolveStoreOwnerRoot } from '../project-scope.js';
import { restoreGoal } from './copy.js';
import { copyGoalsNow } from './copy-stamp.js';
import { isGone, type OpenGoal, openGoals } from './current.js';
import { GOAL_QUIET_MS } from './driver.js';
import { type GoalTakeover, takeoverGoal } from './runtime.js';

/** What {@link resumeGoal} did. */
export interface GoalResumeResult {
  /** The goal's folder. */
  readonly dir: string;
  /** Whether its files came back from the store. */
  readonly restored: boolean;
  /** Files the stored copy never held, when it was restored. */
  readonly notStored: readonly { readonly path: string; readonly bytes: number }[];
  /** Files of which the store holds a second version, a damaged one included; the good one came back. */
  readonly otherVersions: readonly string[];
  /** The runtime's hand-over: old and new holder, open criteria and the next step. */
  readonly handover: Extract<GoalTakeover, { ok: true }>;
  /** What the store does not hold of the goal now, when anything. */
  readonly gap?: string;
}

const folderOf = (goal: OpenGoal): string => join(goal.root, goal.dir);

/** A goal's folder with what tells two of the same name apart. */
const described = (goal: OpenGoal): string =>
  `${goal.slug} in ${folderOf(goal)} (revision ${goal.run.engineRevision}, last active ${new Date(goal.run.updatedAt).toISOString()})`;

/**
 * The one goal a caller means. CLEO never chooses between two.
 *
 * @param goals - The open goals of the project.
 * @param root - Real path of the directory the caller works in.
 * @param verb - The `cleo goal` command that asks.
 * @param options - Its name, and its folder when two checkouts have it.
 * @returns The goal, or why none is meant.
 */
export function chooseGoal(
  goals: readonly OpenGoal[],
  root: string,
  verb: 'resume' | 'end',
  options: { readonly slug?: string; readonly folder?: string },
): EngineResult<OpenGoal> {
  const { slug, folder } = options;
  const open = goals.filter(
    (goal) =>
      (!slug || goal.slug === slug) && (!folder || folderOf(goal) === resolve(root, folder)),
  );
  const [goal] = open;
  if (!goal) {
    const what = [slug, folder && `in ${folder}`].filter(Boolean).join(' ') || 'here';
    // @sync-invariant none:input-shape no such open goal; nothing is written
    return engineError('E_NOT_FOUND', `No open goal ${what}`, {
      exitCode: ExitCode.NOT_FOUND,
      fix: 'cleo goal status --open',
    });
  }
  if (open.length === 1) return engineSuccess(goal);
  const sameName = open.every((each) => each.slug === goal.slug);
  // @sync-invariant none:input-shape the caller names one goal; nothing is written
  return engineError(
    'E_GOAL_AMBIGUOUS',
    `Several goals are open: ${open.map(described).join(', ')}`,
    {
      exitCode: ExitCode.VALIDATION_ERROR,
      fix: sameName
        ? `Name the folder: cleo goal ${verb} ${goal.slug} --folder ${shellQuote(folderOf(goal))}`
        : `Name one: cleo goal ${verb} <slug>`,
    },
  );
}

/**
 * Continue an open goal in the calling harness session.
 *
 * @param projectRoot - Directory the caller works in.
 * @param options - The goal (default: the only open one), its folder when two checkouts
 *   have it, and the session it is taken from.
 * @returns The hand-over, or why nothing was taken over.
 */
export async function resumeGoal(
  projectRoot: string,
  options: { readonly slug?: string; readonly folder?: string; readonly from?: string } = {},
): Promise<EngineResult<GoalResumeResult>> {
  const root = realpathSync(projectRoot);
  const { folder: wanted, from } = options;
  // A goal of the harness itself goes on in its own session only.
  const named = (await openGoals(root)).filter((goal) => !goal.inHarness);
  const chosen = chooseGoal(named, root, 'resume', options);
  if (!chosen.success) return chosen;
  const goal = chosen.data;
  const busy = named.find(
    (other) =>
      other !== goal &&
      other.slug === goal.slug &&
      !isGone(other) &&
      Date.now() - other.run.updatedAt < GOAL_QUIET_MS,
  );
  if (busy) {
    // @sync-invariant none:local-only two goal folders on this device; nothing is written
    return engineError(
      'E_GOAL_ACTIVE_ELSEWHERE',
      `Nothing was taken over: ${described(busy)} was active in the last ${GOAL_QUIET_MS / 60_000} minutes, beside ${described(goal)}`,
      {
        exitCode: ExitCode.VALIDATION_ERROR,
        fix: 'One goal is driven in one folder. Continue the active one, or stop its session and try again later.',
      },
    );
  }
  const folder = folderOf(goal);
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
  const home = goal.files ? realpathSync(resolveStoreOwnerRoot(root)) : goal.root;
  const there = root === home ? '' : `cd ${shellQuote(home)} && `;
  if (goal.files === 'interrupted') {
    // @sync-invariant none:local-only the runtime finishes its own import; nothing is written
    return engineError(
      'E_GOAL_RESTORE_INTERRUPTED',
      `Nothing was taken over: a restore of ${goal.slug} was interrupted`,
      {
        exitCode: ExitCode.VALIDATION_ERROR,
        fix: `${there}cleo-goal import --finish ${goal.slug}`,
      },
    );
  }
  if (there) {
    const where = wanted && !goal.files ? ` --folder ${shellQuote(folder)}` : '';
    // @sync-invariant none:input-shape a session drives a goal only where it works; nothing is written
    return engineError(
      'E_TAKEOVER_ELSEWHERE',
      `Nothing was taken over: ${goal.slug} belongs to ${home}, and this session works in ${root}`,
      {
        exitCode: ExitCode.VALIDATION_ERROR,
        fix: `Start a session there: ${there}cleo goal resume ${goal.slug}${where}`,
      },
    );
  }
  const restored = goal.files ? await restoreGoal(goal.id, root) : null;
  if (restored && !restored.success) return restored;
  const taken = takeoverGoal(root, root, goal.slug, from);
  if (!taken.success) return taken;
  const gap = await copyGoalsNow(root);
  return engineSuccess({
    dir: join(root, goal.dir),
    restored: restored !== null,
    notStored: restored?.data.notStored ?? [],
    otherVersions: restored?.data.otherVersions ?? [],
    handover: taken.data,
    ...(gap && { gap }),
  });
}
