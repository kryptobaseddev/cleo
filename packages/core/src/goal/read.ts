/**
 * Goal reads a host serves (T16332): the status without check output, the run's
 * progress and one drafted contract. Read-only.
 *
 * @task T16332
 */

import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { EngineResult, GoalDraftEntry, GoalStatusReport } from '@cleocode/contracts';
import { engineError, engineSuccess } from '@cleocode/contracts/engine-result.js';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { GOAL_RUN_STATES, GOAL_RUNTIME_SCHEMA_VERSION } from '@cleocode/contracts/goal-runtime.js';
import type {
  GoalDraftShowResult,
  GoalListParams,
  GoalListResult,
  GoalProgressResult,
  GoalStatusResult,
  ProjectGoal,
} from '@cleocode/contracts/operations/goal';
import type { GoalRuntimeStatus } from '@cleocode/goal/status';
import { getProjectRoot } from '../paths.js';
import { draftDirectories, GOAL_ID, isStoredDraft, readDraft } from './draft-paths.js';
import { boundHookFile, goalDriver } from './driver.js';
import { GOAL_PACKAGE, projectGoalReader, recordedTurns } from './runtime.js';
import { draftedGoals, goalStatus } from './status.js';

/**
 * A failed read as a host gets it. The cause can name a path of the host or quote
 * a file or program output, so only `cleo goal status` on the host shows it.
 */
function refusal(
  code = 'E_VALIDATION',
  exitCode: number = ExitCode.VALIDATION_ERROR,
): EngineResult<never> {
  // @sync-invariant none:input-shape this project's goals cannot be read; nothing is written
  return engineError(code, "This project's goals cannot be read", {
    exitCode,
    fix: `On the host, run cleo goal status. If that works, install ${GOAL_PACKAGE}@latest there and unset OCGOAL_CLEO_BIN`,
  });
}

/** {@link goalStatus} without the cause of a failure or anything of a `goal.yaml` a host may not read. */
async function readStatus(
  opts: Parameters<typeof goalStatus>[0],
): Promise<EngineResult<GoalStatusReport>> {
  const status = await goalStatus(opts);
  if (!status.success) return refusal(status.error.code, status.error.exitCode);
  const root = opts?.projectRoot ?? getProjectRoot();
  const goals: GoalDraftEntry[] = [];
  try {
    for (const { slug, title, tasks, problem } of status.data.goals) {
      const shown = !problem && (await isStoredDraft(root, slug));
      goals.push(
        shown
          ? { slug, title, tasks }
          : { slug, title: null, tasks: [], problem: 'goal.yaml cannot be read' },
      );
    }
  } catch {
    return refusal();
  }
  return engineSuccess({ ...status.data, goals });
}

const PROJECT_LIMIT = 25;

/** Check paths before the runtime reads them. A current draft shadows a legacy run. */
async function projectFolders(root: string) {
  const folders = new Map<string, 'draft' | 'run' | 'linked' | 'external'>();
  for (const dir of new Set(await draftDirectories(root))) {
    if (!lstatSync(dir, { throwIfNoEntry: false })) continue;
    if (dir === root || realpathSync(dir) !== dir) throw Error('Linked goal store');
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      if (!GOAL_ID.test(item.name) || folders.has(item.name)) continue;
      if (item.isSymbolicLink()) {
        folders.set(item.name, 'external');
        continue;
      }
      if (!item.isDirectory()) continue;
      const files = readdirSync(join(dir, item.name), { withFileTypes: true });
      if (files.some((file) => file.isSymbolicLink())) folders.set(item.name, 'linked');
      else if (files.some((file) => file.name === 'run.json')) folders.set(item.name, 'run');
      else if (files.some((file) => file.name === 'goal.yaml')) folders.set(item.name, 'draft');
    }
  }
  return folders;
}

function emptyGoal(slug: string, state: 'linked' | 'draft' | 'unreadable'): ProjectGoal {
  return {
    slug,
    title: slug,
    state,
    progress: null,
    harness: null,
    startedBy: null,
    holder: null,
    driven: 'unknown',
    lastTurnAt: null,
    quietSince: null,
  };
}

function agentName(name: unknown, session: string | null) {
  return typeof name === 'string' &&
    name !== session &&
    /^[\w.@-]{1,96}$/.test(name) &&
    !name.startsWith('ses_') &&
    !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(name)
    ? name
    : null;
}

async function goalTitle(root: string, slug: string, title: unknown) {
  if (!title && (await isStoredDraft(root, slug))) {
    const { parse } = await import('yaml');
    title = parse(await readDraft(root, slug))?.title;
  }
  const chars = [...(typeof title === 'string' ? title.replace(/\p{Cc}/gu, ' ').trim() : '')];
  return chars.length > 80 ? chars.slice(0, 79).join('') + '…' : chars.join('') || slug;
}

// A project read must never start a CLI or ask the host session for its task rollup.
const skipRollup = {
  task: () => null,
  children: () => null,
  sagaMembers: () => null,
  rollup: () => null,
};

/** List live goals in one project without a session, evidence, paths or command output. */
export async function listProjectGoals(
  opts: GoalListParams & {
    projectRoot?: string;
    env?: Readonly<Record<string, string | undefined>>;
  } = {},
): Promise<EngineResult<GoalListResult>> {
  const missing = () =>
    engineError<GoalListResult>('E_NOT_FOUND', 'No such goal in this project', {
      exitCode: ExitCode.NOT_FOUND,
    });
  if (opts.slug !== undefined && !GOAL_ID.test(opts.slug)) return missing();
  try {
    const root = realpathSync(opts.projectRoot ?? getProjectRoot());
    const folders = await projectFolders(root);
    const goals: GoalListResult['goals'] = [];
    const runs = [...folders.keys()]
      .filter((slug) => {
        const kind = folders.get(slug);
        return (
          kind !== 'external' && (opts.slug === undefined ? kind !== 'draft' : slug === opts.slug)
        );
      })
      .sort();
    if (opts.slug !== undefined && !runs.length) return missing();
    const read = runs.some((slug) => folders.get(slug) === 'run')
      ? await projectGoalReader(opts.env)
      : null;
    // Only pre-T426 runtimes need a project-wide read. It scans every folder, even for a slug.
    let live: GoalRuntimeStatus | null | undefined;
    let total = 0;
    for (const slug of runs) {
      const kind = folders.get(slug);
      if (kind === 'draft' || kind === 'linked') {
        total++;
        if (goals.length >= PROJECT_LIMIT) continue;
        const goal = emptyGoal(slug, kind);
        if (kind === 'draft') goal.title = await goalTitle(root, slug, null);
        goals.push(goal);
        continue;
      }
      if (!read)
        return engineError(
          'E_GOAL_RUNTIME_MISSING',
          'Project goals require the in-process goal runtime',
          { exitCode: ExitCode.DEPENDENCY_ERROR },
        );
      const row = await read(root, { slug, env: {} }).catch(() => null);
      if (
        !row ||
        row.schema !== 'open-goal.status/v1' ||
        row.slug !== slug ||
        !row.runId ||
        !row.status ||
        row.status === 'draft' ||
        !GOAL_RUN_STATES.includes(row.status) ||
        (row.state !== 'live' && row.state !== 'finished')
      ) {
        if (runs.length === 1)
          return engineError('E_GOAL_RUNTIME_FAILED', 'Cannot read goal ' + slug, {
            exitCode: ExitCode.DEPENDENCY_ERROR,
          });
        total++;
        if (goals.length < PROJECT_LIMIT) goals.push(emptyGoal(slug, 'unreadable'));
        continue;
      }
      if (row.state === 'finished' && opts.slug === undefined) continue;
      total++;
      if (goals.length >= PROJECT_LIMIT) continue;
      let progress: ProjectGoal['progress'] = null;
      let title = 'title' in row ? row.title : null;
      if ('proven' in row || 'total' in row) {
        // A missing lock makes both counts explicitly unknown. Never borrow another run's proof.
        const proven = 'proven' in row ? row.proven : null;
        const count = 'total' in row ? row.total : null;
        if (
          typeof proven === 'number' &&
          typeof count === 'number' &&
          Number.isSafeInteger(proven) &&
          Number.isSafeInteger(count) &&
          proven >= 0 &&
          count > 0 &&
          proven <= count
        ) {
          progress = { proven, total: count };
        }
      } else {
        if (live === undefined) {
          live = [...folders.values()].some((kind) => kind === 'linked' || kind === 'external')
            ? null
            : await read(root, { env: {}, cleo: skipRollup }).catch(() => null);
          if (live && live.schemaVersion !== GOAL_RUNTIME_SCHEMA_VERSION) return refusal();
        }
        if (live?.goal === slug && live.runId === row.runId && live.updatedAt === row.updatedAt) {
          title = live.title;
          progress = { proven: live.proven, total: live.total };
        }
      }
      const turns = recordedTurns(row);
      const bound = row.bound ?? null;
      const harness = bound?.harness ?? row.harness;
      const { driven, lastTurnAt, quietSince } = goalDriver(
        { goal: slug, status: row.status, bound },
        turns,
        boundHookFile(root, row.runId, {
          harness: bound?.harness ?? null,
          sessionId: turns.sessionId,
        }),
      );
      let holder: string | null = null;
      if (driven === 'yes' && bound?.harness && bound.sessionID) {
        const { goalHolder } = await import('./start-authority.js');
        holder = await goalHolder(root, bound.harness, bound.sessionID).catch(() => null);
      }
      goals.push({
        slug,
        title: await goalTitle(root, slug, title).catch(() => slug),
        state: row.status,
        progress,
        harness: typeof harness === 'string' && /^[\w.-]{1,64}$/.test(harness) ? harness : null,
        startedBy: agentName(row.provenance?.agent, turns.sessionId),
        holder: agentName(holder, turns.sessionId),
        driven,
        lastTurnAt,
        quietSince,
      });
    }
    return engineSuccess<GoalListResult>({
      version: 1,
      view: 'project',
      total,
      truncated: total > goals.length,
      goals,
    });
  } catch {
    return engineError('E_GOAL_RUNTIME_FAILED', 'The project goal store could not be read', {
      exitCode: ExitCode.DEPENDENCY_ERROR,
    });
  }
}

/**
 * {@link goalStatus} for a host: only the fields the contract lists. Left out are
 * each criterion's `detail` and the verdict's `lines`, which can quote check output,
 * the id of the harness session a run is bound to, why a draft cannot be read (it can
 * name a path or quote the file), and whatever else the runtime reports.
 * `cleo goal status` keeps them all.
 *
 * @param opts - Project root, a task to filter by, and the environment.
 * @returns The report, or a refusal without its cause.
 */
export async function hostedGoalStatus(
  opts: {
    projectRoot?: string;
    taskId?: string;
    env?: Readonly<Record<string, string | undefined>>;
  } = {},
): Promise<EngineResult<GoalStatusResult>> {
  const status = await readStatus(opts);
  if (!status.success) return status;
  const { runtime, install, live, goals, continuationWarning } = status.data;
  const report = { runtime, install, goals, continuationWarning };
  if (!live) return engineSuccess({ ...report, live });
  return engineSuccess({
    ...report,
    live: {
      schemaVersion: live.schemaVersion,
      goal: live.goal,
      runId: live.runId,
      title: live.title,
      status: live.status,
      harness: live.harness,
      bound: live.bound && {
        harness: live.bound.harness,
        stops: live.bound.stops,
        seen: live.bound.seen,
      },
      recovery: live.recovery && {
        reason: live.recovery.reason,
        since: live.recovery.since,
        note: live.recovery.note,
        resume: live.recovery.resume,
        abort: live.recovery.abort,
      },
      refusal: live.refusal,
      priority: live.priority,
      turn: live.turn,
      reason: live.reason,
      criteria: live.criteria.map(({ id, statement, status, essential, invariant, by }) => ({
        id,
        statement,
        status,
        essential,
        invariant,
        by,
      })),
      proven: live.proven,
      total: live.total,
      budget: live.budget,
      verdict: live.verdict && { passed: live.verdict.passed, turn: live.verdict.turn },
      blocker: live.blocker,
      updatedAt: live.updatedAt,
    },
  });
}

/** Run states with no next step. */
const ENDED: readonly string[] = ['complete', 'failed', 'aborted', 'superseded'];

/**
 * The run {@link goalStatus} reports, cut to its progress: the tasks it serves,
 * each criterion's state and the first one still open.
 *
 * @param opts - Project root, a task to filter by, and the environment.
 * @returns The progress, or a refusal without its cause.
 */
export async function goalProgress(
  opts: {
    projectRoot?: string;
    taskId?: string;
    env?: Readonly<Record<string, string | undefined>>;
  } = {},
): Promise<EngineResult<GoalProgressResult>> {
  const status = await readStatus(opts);
  if (!status.success) return status;
  const { runtime, live, goals, continuationWarning } = status.data;
  if (!live?.goal) return engineSuccess({ runtime, run: null });
  const open = ENDED.includes(live.status)
    ? undefined
    : live.criteria.find((c) => c.essential && c.status !== 'pass');
  return engineSuccess({
    runtime,
    run: {
      goal: live.goal,
      runId: live.runId,
      title: live.title,
      status: live.status,
      reason: live.reason,
      harness: live.harness?.name ?? null,
      tasks: goals.find((g) => g.slug === live.goal)?.tasks ?? [],
      turn: live.turn,
      proven: live.proven,
      total: live.total,
      criteria: live.criteria.map(({ id, statement, status, essential, invariant }) => ({
        id,
        statement,
        status,
        essential,
        invariant,
      })),
      next: open?.id ?? null,
      budgetRatio: live.budget.ratio,
      blocker: live.blocker?.reason ?? null,
      updatedAt: live.updatedAt,
    },
    ...(continuationWarning !== undefined ? { continuationWarning } : {}),
  });
}

/**
 * One drafted goal's contract, by slug.
 *
 * Drafts are looked up as goal start does. The slug is matched against the goal
 * directories before it becomes part of a path, and a `goal.yaml` that links to a
 * file outside the goal stores is not read.
 *
 * @param opts - The slug and the project root.
 * @returns The contract with its lock and issues, or `E_NOT_FOUND`.
 */
export async function goalDraftShow(opts: {
  slug: string;
  projectRoot?: string;
}): Promise<EngineResult<GoalDraftShowResult>> {
  const root = realpathSync(opts.projectRoot ?? getProjectRoot());
  let entry: GoalDraftEntry | undefined;
  let text: string | undefined;
  try {
    entry = (await draftedGoals(root)).find((g) => g.slug === opts.slug);
    if (entry && (await isStoredDraft(root, entry.slug))) text = await readDraft(root, entry.slug);
  } catch {
    return refusal();
  }
  if (!entry || text === undefined) {
    // @sync-invariant none:input-shape no drafted goal has this slug; nothing is written
    return engineError('E_NOT_FOUND', `No drafted goal named '${opts.slug}'`, {
      exitCode: ExitCode.NOT_FOUND,
      fix: 'cleo goal status',
    });
  }
  const { parseContract } = await import('./contract/parse.js');
  const { contract, issues, lock } = parseContract(text, {
    slug: entry.slug,
    projectRoot: root,
  });
  return engineSuccess({
    slug: entry.slug,
    tasks: entry.tasks,
    lock,
    contract: contract ?? null,
    issues,
  });
}
