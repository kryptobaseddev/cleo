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
import type { GoalContract, GoalHarnessHook, GoalPlanView, PlanChange } from '@cleocode/contracts';
import {
  type EngineResult,
  engineError,
  engineSuccess,
} from '@cleocode/contracts/engine-result.js';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { shellQuote } from '../lib/shell-quote.js';
import { resolveStoreOwnerRoot } from '../project-scope.js';
import type { AdoptedFrom } from './adopt.js';
import { restoreGoal } from './copy.js';
import { copyGoalsNow } from './copy-stamp.js';
import {
  continuedBy,
  type GoalMoves,
  isGone,
  isNamed,
  movesOf,
  type OpenGoal,
  openGoals,
} from './current.js';
import { GOAL_QUIET_MS, goalHarnessHook } from './driver.js';
import { contractIn, readRun } from './run-file.js';
import { type GoalTakeover, takeoverGoal } from './runtime.js';
import type { GoalClaims } from './task-claims.js';

/** Most bytes of a hand-over, the owner's text apart: that one is always whole. */
export const GOAL_HANDOVER_BYTES = 8192;

/** Most bytes of the unknown keys named in a hand-over. */
const UNREAD_BYTES = 1024;

type Handover = Extract<GoalTakeover, { ok: true }>;

/** What binds a session from its first step, each rule whole or absent. In order of need. */
interface HandoverRules {
  readonly protect: readonly string[];
  /** What must stay true the whole run, also when it holds now. A broken one is in `criteria` too. */
  readonly invariants: readonly Omit<HandoverCriterion, 'detail'>[];
  readonly constraints: readonly string[];
  readonly nonGoals: readonly string[];
  readonly stop: GoalContract['stop'];
  /** Level, delegated acts and own decisions, and what still stops for the owner. */
  readonly autonomy: readonly string[];
  readonly tasks: {
    readonly ids: readonly string[];
    readonly commits?: string;
    readonly saga?: string;
    readonly epics?: readonly string[];
  };
  readonly scope: GoalContract['scope'];
  /** They bind until the owner vetoes them. */
  readonly assumptions: readonly { readonly id: string; readonly text: string }[];
}

type HandoverCriterion = NonNullable<Handover['criteria']>[number];

/** A hand-over that would be too long: the facts of the run whole, and of the rest what fits. */
export type ShortHandover = Omit<Handover, 'brief'> & {
  readonly rules: Partial<HandoverRules>;
  /** How to work on the goal, as the runtime says it. */
  readonly protocol?: string;
  /** Criteria in all, by state. Only open ones are listed in `criteria`. */
  readonly counts: Readonly<Record<string, number>>;
  readonly omitted: {
    /** Open criteria that are not listed. */
    readonly openCriteria: number;
    /** Open criteria that stand before every listed one and found no room: the work starts there. */
    readonly before?: readonly string[];
    /** Every other part that is missing. */
    readonly parts: readonly string[];
    /** Prints everything, for the session that holds the goal; it takes over like `cleo goal resume`. */
    readonly read: string;
    /** Keys of the goal.yaml that CLEO does not know, the first ones. Their text is in that file. */
    readonly unread?: readonly string[];
    /** Set when something is missing that the first step needs. */
    readonly first?: string;
  };
};

/** What {@link resumeGoal} did. */
export interface GoalResumeResult {
  /** Differences between the locked task links and the board at takeover. */
  readonly criterionChanges?: string;
  /** First: whether the program that continues the goal is in place in this harness (T16655). */
  readonly driver: GoalHarnessHook;
  /** What the runtime says will not work here, when anything. */
  readonly limits?: readonly string[];
  /** Claims on the goal's tasks that were not this session's: the old holder's moved, others kept. */
  readonly claims?: GoalClaims;
  /** Where a split or combine brought its criteria from and to, when one did. */
  readonly moves?: GoalMoves;
  /** The goal's folder. */
  readonly dir: string;
  /** Whether its files came back from the store. */
  readonly restored: boolean;
  /** Files the stored copy never held, when it was restored. */
  readonly notStored: readonly { readonly path: string; readonly bytes: number }[];
  /** Files of which the store holds a second version, a damaged one included; the good one came back. */
  readonly otherVersions: readonly string[];
  /** The runtime's hand-over: old and new holder, open criteria and the next step. */
  readonly handover: Handover | ShortHandover;
  /** The plan the goal belongs to. */
  readonly plans?: readonly GoalPlanView[];
  /** Set when that plan was edited since the goal was made from it. */
  readonly planChange?: PlanChange;
  /** The goal's criteria as steps: the ones that hold, and the first that does not. */
  readonly steps?: {
    readonly finished: readonly string[];
    readonly next: { readonly id: string; readonly statement: string } | null;
  };
  /** What the store does not hold of the goal now, when anything. */
  readonly gap?: string;
  /** Set when the goal was set in a harness itself until now (T16662). */
  readonly continuedFrom?: AdoptedFrom;
}

const folderOf = (goal: OpenGoal): string => join(goal.root, goal.dir);

/** A goal's folder with what tells two of the same name apart. */
const described = (goal: OpenGoal): string =>
  `${goal.slug} in ${folderOf(goal)} (revision ${goal.run.engineRevision}, last active ${new Date(goal.run.updatedAt).toISOString()})`;

/** The rules of a goal, from the contract its run locked. */
function rulesOf(
  contract: GoalContract,
  autonomy: readonly string[],
  criteria: readonly HandoverCriterion[],
): Partial<HandoverRules> {
  const states = new Map(criteria.map(({ id, status }) => [id, status]));
  const { cleo } = contract;
  const ids = cleo?.tasks.map(({ id }) => id) ?? [];
  return {
    protect: contract.protect,
    invariants: contract.invariants.map(({ id, statement }) => ({
      id,
      statement,
      status: states.get(id) ?? 'pending',
    })),
    constraints: contract.constraints,
    nonGoals: contract.non_goals,
    stop: contract.stop,
    autonomy,
    ...(cleo && {
      tasks: {
        ids,
        ...(ids.length > 1 && { commits: 'Every commit message must name all of these tasks.' }),
        ...(cleo.saga && { saga: cleo.saga }),
        ...(cleo.epics && { epics: cleo.epics }),
      },
    }),
    scope: contract.scope,
    assumptions: contract.assumptions
      .filter(({ status }) => status !== 'vetoed')
      .map(({ id, text }) => ({ id, text })),
  };
}

/**
 * A hand-over within {@link GOAL_HANDOVER_BYTES}. One that fits stays as it is. Nothing is
 * cut inside: a part or a criterion is whole, or it is left out and named or counted.
 */
async function fitHandover(
  full: Handover,
  root: string,
  folder: string,
  read: string,
): Promise<Handover | ShortHandover> {
  const fits = (value: Handover | ShortHandover): boolean =>
    Buffer.byteLength(JSON.stringify({ ...value, ownerText: undefined })) <= GOAL_HANDOVER_BYTES;
  if (fits(full)) return full;
  const { criteria = [], brief = '', ok, slug, runId, ownerText, next, ...rest } = full;
  const { outcome, progress, blocker, claim, ...facts } = rest;
  const contract = await contractIn(root, full.slug, folder, readRun(folder));
  const { autonomyLines } = await import('./contract/render.js');
  const rules: Partial<HandoverRules> = contract
    ? rulesOf(contract.contract, autonomyLines(contract.contract), criteria)
    : {};
  const at = brief.lastIndexOf('<goal_protocol>');
  const protocol = at < 0 ? undefined : brief.slice(at);
  // In order of need.
  const parts = Object.entries({
    next,
    ...facts,
    outcome,
    ...rules,
    protocol,
    progress,
    blocker,
    claim,
  }).filter(
    ([, part]) => part !== undefined && part !== '' && !(Array.isArray(part) && part.length === 0),
  );
  // What binds from the first step. Without a readable contract nobody knows its rules.
  const binding = new Set(['next', 'limits', 'outcome', 'rules', ...Object.keys(rules)]);
  const counts: Record<string, number> = {};
  for (const { status } of criteria) counts[status] = (counts[status] ?? 0) + 1;
  const open = criteria.filter(({ status }) => status !== 'pass');
  const keys = contract?.unread ?? [];
  const named = keys.filter(
    (_key, i) => Buffer.byteLength(keys.slice(0, i + 1).join()) <= UNREAD_BYTES,
  );
  const unread =
    named.length < keys.length ? [...named, `and ${keys.length - named.length} more`] : named;
  const omit = (
    openCriteria: number,
    missing: readonly string[],
    before: readonly string[] = [],
  ): ShortHandover['omitted'] => ({
    openCriteria,
    ...(before.length > 0 && { before }),
    parts: missing,
    read,
    ...(unread.length > 0 && { unread }),
    ...((before.length > 0 || missing.some((name) => binding.has(name))) && {
      first:
        'Run the command in read before your first step: it needs a part that is missing here.',
    }),
  });
  // Until a part is in, its name stays in the list of what is missing.
  let missing = [...(contract ? [] : ['rules']), ...parts.map(([name]) => name), 'plan'];
  // From CLEO Goal 0.15.4 each criterion says how it is checked.
  if (!criteria.some(({ check }) => check)) missing.push('checks');
  let short: ShortHandover = {
    ok,
    slug,
    runId,
    ...(ownerText !== undefined && { ownerText }),
    next: `Read the next step first: ${read}`,
    counts,
    rules: {},
    criteria: [],
    // Until a criterion is listed, the first open one is missing.
    omitted: omit(
      open.length,
      missing,
      open.slice(0, 1).map(({ id }) => id),
    ),
  };
  for (const [name, part] of parts) {
    const left = missing.filter((other) => other !== name);
    const added = { [name]: part };
    const candidate: ShortHandover = {
      ...short,
      ...(name in rules ? { rules: { ...short.rules, ...added } } : added),
      omitted: omit(open.length, left, short.omitted.before),
    };
    if (fits(candidate)) [short, missing] = [candidate, left];
  }
  const shown: HandoverCriterion[] = [];
  const before: string[] = [];
  for (const row of open) {
    // A long detail makes way before its criterion does, and then its check.
    const { detail, ...noDetail } = row;
    const { check, ...bare } = noDetail;
    const tries = [{ row, left: missing }];
    const without = (name: string) => [...new Set([...(tries.at(-1)?.left ?? []), name])];
    if (detail) tries.push({ row: noDetail, left: without('details') });
    if (check) tries.push({ row: bare, left: without('checks') });
    for (const { row: shownRow, left } of tries) {
      const candidate = {
        ...short,
        criteria: [...shown, shownRow],
        omitted: omit(open.length - shown.length - 1, left, before),
      };
      if (!fits(candidate)) continue;
      shown.push(shownRow);
      [short, missing] = [candidate, left];
      break;
    }
    if (shown.length === 0) before.push(row.id);
  }
  return short;
}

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
      (!slug || isNamed(goal, slug)) && (!folder || folderOf(goal) === resolve(root, folder)),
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

/** Move the claims of the old holder with the goal. It has moved already, so a failure is only named. */
async function claimsOf(
  root: string,
  goal: OpenGoal,
  run: ReturnType<typeof readRun>,
): Promise<Pick<GoalResumeResult, 'claims' | 'criterionChanges'>> {
  let changes: string | undefined;
  try {
    const read = await contractIn(root, goal.slug, join(root, goal.dir), run);
    const { criterionChanges } = await import('./criterion-changes.js');
    changes = read
      ? await criterionChanges(root, goal.slug, read.contract.criteria, {
          startedAt: run?.createdAt ?? goal.run.startedAt,
        })
      : undefined;
    const tasks = read?.contract.cleo?.tasks.map(({ id }) => id) ?? [];
    if (tasks.length === 0) return changes ? { criterionChanges: changes } : {};
    const { moveGoalClaims } = await import('./task-claims.js');
    const { formerGoalHolder } = await import('./start-authority.js');
    // As the goal was read before the takeover.
    const { harness, harnessSessionId } = goal.run;
    const former =
      harness && harnessSessionId ? await formerGoalHolder(root, harness, harnessSessionId) : null;
    return {
      claims: await moveGoalClaims(root, tasks, former),
      ...(changes && { criterionChanges: changes }),
    };
  } catch (error) {
    return {
      claims: {
        moved: [],
        kept: [],
        unread: `${error instanceof Error ? error.message : String(error)}. Look at each task with cleo claim show <id>`,
      },
      ...(changes && { criterionChanges: changes }),
    };
  }
}

/** The goal's plan and steps. The goal has moved already, so what cannot be read is left out. */
async function planAndSteps(
  root: string,
  goal: OpenGoal,
  run: ReturnType<typeof readRun>,
): Promise<Pick<GoalResumeResult, 'plans' | 'planChange' | 'steps'>> {
  const folder = join(root, goal.dir);
  const contract = (await contractIn(root, goal.slug, folder, run).catch(() => undefined))
    ?.contract;
  if (!contract || !run) return {};
  const holds = (id: string): boolean => run.criteria[id]?.status === 'pass';
  const next = contract.criteria.find(({ id, essential }) => essential && !holds(id));
  const { planLinks, plansOfGoal } = await import('../plan/links.js');
  const { checkedPlanChange, planChangeOf } = await import('../plan/change.js');
  const plans = await plansOfGoal(root, contract).catch(() => []);
  const { change } = await checkedPlanChange(() =>
    planChangeOf(root, {
      tasks: contract.cleo?.tasks.map(({ id }) => id) ?? [],
      startedAt: run.createdAt ?? 0,
      criteria: contract.criteria.map(({ id }) => ({ status: holds(id) ? 'pass' : 'unknown' })),
      plans: planLinks(contract.meta),
    }),
  );
  return {
    ...(plans.length > 0 && { plans }),
    ...(change && { planChange: change }),
    steps: {
      finished: contract.criteria.flatMap(({ id }) => (holds(id) ? [id] : [])),
      next: next ? { id: next.id, statement: next.statement } : null,
    },
  };
}

/** The way out for a goal that CLEO 2026.12.30 or older drafted or moved (T16662). */
const unfairProtection = (slug: string, file: string): string =>
  `This goal may never pass: its contract protects .cleo/**, a line CLEO wrote until 2026.12.30, and every new or changed file there counts against it, also those CLEO writes. If a verdict says INTEGRITY, run: grep -vxF '  - .cleo/**' ${shellQuote(file)} | cleo-goal amend ${slug} --file - --reason 'CLEO wrote this protection, not the owner' (CLEO Goal 0.16 or later). It changes nothing yet and answers with the question for the owner. Do not edit goal.yaml itself: it must fit its lock.`;

/**
 * Continue an open goal in the calling harness session.
 *
 * @param projectRoot - Directory the caller works in.
 * @param options - The goal (default: the only open one), its folder when two checkouts
 *   have it, the session it is taken from, and `full` for a hand-over of any size.
 * @returns The hand-over, or why nothing was taken over.
 */
export async function resumeGoal(
  projectRoot: string,
  options: {
    readonly slug?: string;
    readonly folder?: string;
    readonly from?: string;
    /** The caller's harness, when the environment names several. */
    readonly harness?: string;
    /** The caller's session in it. */
    readonly session?: string;
    readonly full?: boolean;
  } = {},
): Promise<EngineResult<GoalResumeResult>> {
  const root = realpathSync(projectRoot);
  const { folder: wanted } = options;
  const open = await openGoals(root);
  const driven = open.filter((goal) => !goal.inHarness);
  // Without a name, a goal CLEO started comes before one set in a harness.
  const named = options.slug || driven.length === 0 ? open : driven;
  const chosen = chooseGoal(named, root, 'resume', options);
  if (!chosen.success) {
    // A task id means the goal that serves it, as cleo goal status --task shows it (T16683).
    const served =
      options.slug && !open.some((goal) => isNamed(goal, options.slug ?? ''))
        ? await (await import('./task-goals.js')).goalsOfTask(root, options.slug)
        : undefined;
    if (served?.open.length) {
      const meant = chooseGoal(served.open, root, 'resume', { folder: options.folder });
      return meant.success ? resumeGoal(root, { ...options, slug: meant.data.slug }) : meant;
    }
    if (served?.drafts.length) {
      // @sync-invariant none:input-shape a draft has no run to take over; nothing is written
      return engineError(
        'E_NOT_FOUND',
        `No open goal for ${options.slug}: ${served.drafts.join(', ')} is drafted and has no open run`,
        { exitCode: ExitCode.NOT_FOUND, fix: `cleo goal start ${served.drafts[0]}` },
      );
    }
    const next = options.slug && (await continuedBy(root, options.slug));
    // The session that held the old goal does not hold this one.
    return next
      ? resumeGoal(root, { ...options, slug: next, folder: undefined, from: undefined })
      : chosen;
  }
  const goal = chosen.data;
  if (goal.inHarness && goal.root === root) {
    const { adoptHarnessGoal } = await import('./adopt.js');
    const adopted = await adoptHarnessGoal(root, goal, options, driven);
    if (!adopted.success) return adopted;
    const { slug, holder, from } = adopted.data;
    // The folder named the project; the new goal has one of its own.
    const next = { ...options, slug, folder: undefined, from: holder };
    const taken = await resumeGoal(root, next);
    return taken.success ? engineSuccess({ ...taken.data, continuedFrom: from }) : taken;
  }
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
  const retry = `cleo goal resume ${goal.slug}${wanted ? ` --folder ${shellQuote(join(root, goal.dir))}` : ''}`;
  // A goal that was moved here waits under a stand-in named after it: no session to ask about.
  const holder = goal.run.harnessSessionId;
  const from = options.from ?? (holder?.endsWith(`-${goal.slug}`) ? holder : undefined);
  const taken = takeoverGoal(root, root, goal.slug, { ...options, from }, retry);
  if (!taken.success) return taken;
  const handover = options.full
    ? taken.data
    : await fitHandover(taken.data, root, join(root, goal.dir), `${retry} --full`);
  const run = readRun(join(root, goal.dir));
  const harness = run?.bound?.harness ?? null;
  const driver = goalHarnessHook(root, harness);
  if (run?.bound) {
    const { recordTakeover } = await import('./start.js');
    recordTakeover(root, {
      slug: goal.slug,
      runId: run.runId,
      harness,
      harnessSessionId: run.bound.sessionID,
      ...(driver.file !== null && { hookFile: driver.file }),
    });
  }
  const taskState = await claimsOf(root, goal, run);
  const plan = await planAndSteps(root, goal, run);
  const locked = await contractIn(root, goal.slug, join(root, goal.dir), run);
  const limits = [
    ...(taken.data.limits ?? []),
    ...(locked?.contract.protect.includes('.cleo/**')
      ? [unfairProtection(goal.slug, join(root, goal.dir, 'goal.yaml'))]
      : []),
  ];
  const gap = await copyGoalsNow(root);
  const moves = movesOf(goal);
  return engineSuccess({
    driver,
    ...(moves && { moves }),
    ...(limits.length > 0 && { limits }),
    ...taskState,
    ...plan,
    dir: join(root, goal.dir),
    restored: restored !== null,
    notStored: restored?.data.notStored ?? [],
    otherVersions: restored?.data.otherVersions ?? [],
    handover,
    ...(gap && { gap }),
  });
}
