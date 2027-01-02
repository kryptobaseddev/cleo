/**
 * `cleo goal status` — the project's drafted goals, the CLEO tasks they serve,
 * and the live run (T13821).
 *
 * The live run comes only from what `cleo-goal status --json` reports, read
 * in-process when the runtime exports it (versioned; an unknown schema version
 * is refused), never from the runtime's internal files.
 * The drafted goals come from their `goal.yaml`, the contract CLEO writes.
 * Read-only.
 *
 * @epic T13791
 * @task T13821
 */

import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import type {
  EngineResult,
  GoalDraftEntry,
  GoalPlanView,
  GoalStatusReport,
  PlanChange,
} from '@cleocode/contracts';
import { engineError, engineSuccess } from '@cleocode/contracts/engine-result.js';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type { GoalRuntimeStatus } from '@cleocode/contracts/goal-runtime.js';
import { isWithin } from '../nexus/stored-roots.js';
import { getProjectRoot, resolveStoreCleoDir } from '../paths.js';
import { draftDirectories, draftPath, GOAL_ID, readDraftFile } from './draft-paths.js';
import {
  boundHookFile,
  type GoalTurns,
  goalDriver,
  goalStalledSince,
  hasTrustRecord,
  knownGoalTurns,
  unprovenContinuation,
} from './driver.js';
import {
  GOAL_INSTALL_COMMAND,
  projectGoalReader,
  readGoalStatus,
  readGoalTurns,
  resolveGoalBin,
} from './runtime.js';

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

const record = (v: Json | undefined): v is { [key: string]: Json } =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** The tasks a contract serves: `cleo.tasks` and every task a criterion `proves`. */
function contractTasks(contract: { [key: string]: Json }): string[] {
  const ids = new Set<string>();
  const cleo = contract.cleo;
  if (record(cleo) && Array.isArray(cleo.tasks)) {
    for (const t of cleo.tasks) {
      const id = typeof t === 'string' ? t : record(t) && typeof t.id === 'string' ? t.id : '';
      if (id) ids.add(id);
    }
  }
  for (const c of Array.isArray(contract.criteria) ? contract.criteria : []) {
    if (!record(c) || !Array.isArray(c.proves)) continue;
    for (const ref of c.proves) if (typeof ref === 'string') ids.add(ref.split('#')[0] ?? ref);
  }
  return [...ids].sort();
}

/**
 * The project's drafts, in the same store precedence as goal start.
 *
 * The YAML library loads only when there is a `goal.yaml` to parse (T15623).
 *
 * @param projectRoot - Project root.
 * @returns One entry per goal directory holding a `goal.yaml`, by slug.
 */
export async function draftedGoals(projectRoot: string): Promise<GoalDraftEntry[]> {
  const entries = new Map<string, GoalDraftEntry>();
  const stores = await draftDirectories(projectRoot);
  for (const dir of new Set(stores)) {
    if (!existsSync(dir)) continue;
    if (!isWithin(realpathSync(projectRoot), realpathSync(dir))) {
      // @sync-invariant none:local-only a goal folder of this device; nothing is written
      throw new Error('Expected a goal store inside this project');
    }
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      const contractPath = join(dir, d.name, 'goal.yaml');
      if (
        !GOAL_ID.test(d.name) ||
        entries.has(d.name) ||
        (!d.isDirectory() && !d.isSymbolicLink()) ||
        !existsSync(contractPath) ||
        (dir !== stores[0] && draftPath(stores, d.name) !== contractPath)
      )
        continue;
      const entry: GoalDraftEntry = { slug: d.name, title: null, tasks: [] };
      const { parse: parseYaml } = await import('yaml');
      try {
        const contract = parseYaml(readDraftFile(projectRoot, contractPath)) as Json;
        if (record(contract)) {
          entry.title = typeof contract.title === 'string' ? contract.title : null;
          entry.tasks = contractTasks(contract);
          if (record(contract.meta) && contract.meta.plan) {
            const { planLinks } = await import('../plan/links.js');
            const plans = planLinks(contract.meta);
            if (plans.length > 0) entry.plans = plans;
          }
        }
      } catch (err) {
        entry.problem = `Cannot read goal.yaml: ${(err as Error).message}`;
      }
      entries.set(d.name, entry);
    }
  }
  return [...entries.values()].sort((a, b) => a.slug.localeCompare(b.slug));
}

/** The plans of a task beside its goals: which has no goal yet, and whether a goal's was edited. */
async function plansBeside(
  root: string,
  taskId: string,
  goals: readonly GoalDraftEntry[],
  onStoreRead?: () => void,
): Promise<Pick<GoalStatusReport, 'plans' | 'plansUnread' | 'planChange'>> {
  if (!existsSync(join(resolveStoreCleoDir(root), 'cleo.db'))) return {};
  onStoreRead?.();
  try {
    const { plansOfTask, planView } = await import('../plan/links.js');
    const { readPlan } = await import('../plan/view.js');
    const { checkedPlanChange, planChangeOf } = await import('../plan/change.js');
    // A draft has no run; the version it was made from is in its own link.
    const made = goals.find((goal) => goal.plans);
    const { change } = await checkedPlanChange(async () =>
      made ? planChangeOf(root, { ...made, startedAt: 0, criteria: [] }) : null,
    );
    const linked = goals.flatMap((goal) => goal.plans?.map(({ ref }) => ref) ?? []);
    // A goal that names no plan belongs to every plan of its task.
    const covered = goals.some((goal) => !goal.plans);
    const plans: GoalPlanView[] = [];
    for (const plan of await plansOfTask(root, taskId)) {
      const view = covered || linked.includes(plan.ref) ? null : await readPlan(root, plan.ref);
      const free = view?.success && !['waiting-for-owner', 'done'].includes(view.data.state);
      plans.push({ ...planView(plan), ...(free && { start: `cleo plan start ${plan.ref}` }) });
    }
    return { ...(plans.length > 0 && { plans }), ...(change && { planChange: change }) };
  } catch (error) {
    return { plansUnread: error instanceof Error ? error.message : String(error) };
  }
}

/** Whether the plan of the live goal was edited since; its store opens only for a goal with tasks (T16617). */
async function livePlanChange(
  root: string,
  slug: string,
  goals: readonly GoalDraftEntry[],
  onStoreRead?: () => void,
): Promise<PlanChange | null> {
  const { tasks = [], plans } = goals.find((goal) => goal.slug === slug) ?? {};
  if (tasks.length === 0) return null;
  if (!existsSync(join(resolveStoreCleoDir(root), 'cleo.db'))) return null;
  onStoreRead?.();
  const { openGoals } = await import('./current.js');
  const { checkedPlanChange, planChangeOf } = await import('../plan/change.js');
  const { change } = await checkedPlanChange(async () => {
    const run = (await openGoals(realpathSync(root))).find((goal) => goal.slug === slug)?.run;
    return run ? planChangeOf(root, { ...run, tasks, plans }) : null;
  });
  return change;
}

/** Only multiple linked contracts need a second lookup. A draft must not hide a running goal. */
async function taskGoal(
  root: string,
  goals: readonly GoalDraftEntry[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<EngineResult<string | undefined>> {
  if (goals.length <= 1) return engineSuccess(goals[0]?.slug);
  const read = await projectGoalReader(env);
  if (!read && !resolveGoalBin(env)) return engineSuccess(undefined);
  if (read) {
    try {
      const home = realpathSync(root);
      let selected: string | undefined;
      for (const { slug } of goals) {
        const row = await read(home, { slug, env });
        if (row.schema !== 'open-goal.status/v1' || row.slug !== slug)
          // @sync-invariant none:local-only an answer of the goal runtime; caught below
          throw Error('Invalid goal state');
        if (row.state === 'missing' || row.state === 'finished') continue;
        // @sync-invariant none:local-only an answer of the goal runtime; caught below
        if (row.state !== 'live' || !row.runId) throw Error('Invalid goal state');
        if (selected) {
          // @sync-invariant none:input-shape no choice between live runs
          return engineError('E_GOAL_AMBIGUOUS', `Both ${selected} and ${slug} serve this task`, {
            exitCode: ExitCode.VALIDATION_ERROR,
            fix: 'cleo goal status --open',
          });
        }
        selected = slug;
      }
      return engineSuccess(selected);
    } catch {
      // A failed read cannot rule out another live run.
    }
  }
  // @sync-invariant none:local-only no reliable selection, nothing changed
  return engineError('E_GOAL_RUNTIME_FAILED', 'Cannot tell which goal serves this task', {
    exitCode: ExitCode.GENERAL_ERROR,
    fix: 'cleo goal status --open',
  });
}

/**
 * The hook file the runtime shows in the same answer, for a session CLEO has no file of (T16686).
 * The runtime looks in the reader's environment, so only what it finds there says something: the
 * session itself may well read another file.
 */
const shownHookFile = ({ stopHook }: GoalRuntimeStatus): string | null =>
  stopHook?.state === 'installed' && stopHook.trust !== 'awaiting' ? (stopHook.file ?? null) : null;

/** When the session of a quiet goal last worked in CLEO. Only then the store is opened. */
async function holderSeenAt(
  root: string,
  run: GoalRuntimeStatus,
  turns: GoalTurns,
  binding: { readonly harness: string | null; readonly sessionId: string | null },
  onStoreRead?: () => void,
): Promise<number | null> {
  const { harness, sessionId } = binding;
  const quiet = goalStalledSince(run.status, knownGoalTurns(turns, run.bound?.seen === true));
  if (quiet === null || harness === null || sessionId === null) return null;
  if (!existsSync(join(resolveStoreCleoDir(root), 'cleo.db'))) return null;
  onStoreRead?.();
  const { goalHolderSeenAt } = await import('./start-authority.js');
  return goalHolderSeenAt(root, harness, sessionId).catch(() => null);
}

/**
 * The drafted goals and the live run. A missing CLEO Goal bin is a report
 * (`runtime: 'not-installed'` with the install commands), not a failure; an
 * unknown status schema or a failing bin is a failure.
 *
 * @param opts - Project root, a task to filter by, the environment, and a
 *   callback told when a goal's `cleo:` block needs the task store, which
 *   nothing else here opens (T15623).
 * @returns The report, or the runtime's refusal.
 * @example
 * ```ts
 * const r = await goalStatus({ taskId: 'T123' });
 * if (r.success) r.data.live?.status; // the live run, when there is one
 * ```
 */
export async function goalStatus(
  opts: {
    projectRoot?: string;
    taskId?: string;
    env?: Readonly<Record<string, string | undefined>>;
    onStoreRead?: () => void;
  } = {},
): Promise<EngineResult<GoalStatusReport>> {
  const root = opts.projectRoot ?? getProjectRoot();
  const taskId = opts.taskId?.toUpperCase();
  let goals: GoalDraftEntry[];
  try {
    goals = (await draftedGoals(root)).filter((g) => !taskId || g.tasks.includes(taskId));
  } catch (err) {
    // @sync-invariant none:local-only the goal files of this device cannot be read; nothing is written
    return engineError('E_VALIDATION', (err as Error).message, {
      exitCode: ExitCode.VALIDATION_ERROR,
      fix: 'Check .cleo/goal-store.json and ensure the goal directories are readable inside this project.',
    });
  }
  const beside = taskId ? await plansBeside(root, taskId, goals, opts.onStoreRead) : {};
  const selected = taskId ? await taskGoal(root, goals, opts.env) : engineSuccess(undefined);
  if (!selected.success) return selected;
  const live = await readGoalStatus(root, opts.env, undefined, opts.onStoreRead, selected.data);
  if (!live.success) {
    if (live.error.code !== 'E_GOAL_RUNTIME_MISSING') return live;
    return engineSuccess({
      runtime: 'not-installed',
      install: [GOAL_INSTALL_COMMAND],
      live: null,
      goals,
      ...beside,
    });
  }
  // A new draft can reuse an archived name. Its predecessor's proof belongs to the archive.
  if (taskId && 'archived' in live.data && live.data.archived === true) {
    return engineSuccess({ runtime: 'installed', live: null, goals, ...beside });
  }
  // With --task, the live run counts only when it is one of that task's goals.
  const relevant =
    !taskId || (live.data.goal !== null && goals.some((g) => g.slug === live.data.goal));
  const run = relevant ? live.data : null;
  const report: GoalStatusReport = { runtime: 'installed', live: run, goals, ...beside };
  if (!run?.goal) return engineSuccess(report);
  const change = await livePlanChange(root, run.goal, goals, opts.onStoreRead);
  if (change) report.planChange = change;
  const { refusal, harness, bound } = run;
  const ended = ['complete', 'failed', 'aborted', 'superseded', 'none'].includes(run.status);
  if (!ended && Array.isArray(run.cleo?.goal)) {
    const { criterionChanges } = await import('./criterion-changes.js');
    const changes = await criterionChanges(root, run.goal, run.cleo.goal, run, opts.onStoreRead);
    if (changes) report.criterionChanges = changes;
  }
  const refused = refusal?.harness === 'kimi' && refusal.goal === run.goal;
  // Older status replies advertise capabilities but omit the tick's refusal.
  const profileOnly =
    !refusal &&
    harness?.name === 'kimi' &&
    Array.isArray(harness.capabilities) &&
    !harness.capabilities.includes('continuation') &&
    !ended;
  if (refused || profileOnly) {
    const limit = refusal ? refusal.limit : harness?.continuationLimit;
    const retries =
      limit === 1
        ? ' Its Stop hook can retry only once.'
        : typeof limit === 'number' && Number.isSafeInteger(limit) && limit >= 0
          ? ` Its Stop hook can retry at most ${limit} times.`
          : '';
    const remedy =
      typeof refusal?.remedy === 'string' && refusal.remedy.trim()
        ? refusal.remedy
        : 'Send another prompt or use a harness that supports continuation.';
    report.continuationWarning = `Kimi cannot continue goal ${run.goal} automatically.${retries} ${remedy}`;
  }
  if (!ended) {
    const turns = await readGoalTurns(root, run.goal, run.runId, opts.env);
    const binding = {
      harness: bound?.harness ?? null,
      // An older runtime names the session only in its status, not beside the turns.
      sessionId: turns.sessionId ?? bound?.sessionID ?? null,
    };
    const hookFile = boundHookFile(root, run.runId, binding) ?? shownHookFile(run);
    const known = { ...turns, boundAt: turns.boundAt ?? bound?.at ?? null };
    const driver = goalDriver(
      run,
      known,
      hookFile,
      undefined,
      await holderSeenAt(root, run, known, binding, opts.onStoreRead),
    );
    report.driver = driver;
    const unproven = unprovenContinuation(
      run,
      driver.hook,
      hookFile !== null && hasTrustRecord(hookFile),
    );
    if (unproven) report.continuationWarning ??= unproven;
  }
  return engineSuccess(report);
}
