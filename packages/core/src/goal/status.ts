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

import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, sep } from 'node:path';
import type { EngineResult, GoalDraftEntry, GoalStatusReport } from '@cleocode/contracts';
import { engineSuccess } from '@cleocode/contracts/engine-result.js';
import { getProjectRoot } from '../paths.js';
import { GOAL_INSTALL_COMMAND, readGoalStatus } from './runtime.js';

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
 * The real path of a drafted goal's `goal.yaml`, or `null` when a link leads out
 * of the project's own `.opencode/goals`: such a file is never read (T16332).
 *
 * @param projectRoot - Project root.
 * @param slug - Name of a goal directory that holds a `goal.yaml`.
 * @returns The path to read, or `null`.
 */
export function goalContractPath(projectRoot: string, slug: string): string | null {
  const goals = join(realpathSync(projectRoot), '.opencode', 'goals');
  const path = realpathSync(join(goals, slug, 'goal.yaml'));
  return path.startsWith(goals + sep) ? path : null;
}

/**
 * The drafted goals of a project, from each `.opencode/goals/<slug>/goal.yaml`.
 *
 * The YAML library loads only when there is a `goal.yaml` to parse (T15623).
 *
 * @param projectRoot - Project root.
 * @returns One entry per goal directory holding a `goal.yaml`, by slug.
 */
export async function draftedGoals(projectRoot: string): Promise<GoalDraftEntry[]> {
  const dir = join(projectRoot, '.opencode', 'goals');
  if (!existsSync(dir)) return [];
  const entries: GoalDraftEntry[] = [];
  for (const d of readdirSync(dir, { withFileTypes: true })) {
    if (!d.isDirectory() || !existsSync(join(dir, d.name, 'goal.yaml'))) continue;
    const entry: GoalDraftEntry = { slug: d.name, title: null, tasks: [] };
    const contractPath = goalContractPath(projectRoot, d.name);
    if (contractPath === null) {
      entry.problem = 'goal.yaml is a link out of .opencode/goals; not read';
      entries.push(entry);
      continue;
    }
    const { parse: parseYaml } = await import('yaml');
    try {
      const contract = parseYaml(readFileSync(contractPath, 'utf8')) as Json;
      if (record(contract)) {
        entry.title = typeof contract.title === 'string' ? contract.title : null;
        entry.tasks = contractTasks(contract);
      }
    } catch (err) {
      entry.problem = `goal.yaml does not parse: ${(err as Error).message}`;
    }
    entries.push(entry);
  }
  return entries.sort((a, b) => a.slug.localeCompare(b.slug));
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
  const goals = (await draftedGoals(root)).filter(
    (g) => !opts.taskId || g.tasks.includes(opts.taskId),
  );
  const live = await readGoalStatus(root, opts.env, undefined, opts.onStoreRead);
  if (!live.success) {
    if (live.error.code !== 'E_GOAL_RUNTIME_MISSING') return live;
    return engineSuccess({
      runtime: 'not-installed',
      install: [GOAL_INSTALL_COMMAND],
      live: null,
      goals,
    });
  }
  // With --task, the live run counts only when it is one of that task's goals.
  const relevant =
    !opts.taskId || (live.data.goal !== null && goals.some((g) => g.slug === live.data.goal));
  const run = relevant ? live.data : null;
  const report: GoalStatusReport = { runtime: 'installed', live: run, goals };
  if (!run?.goal) return engineSuccess(report);
  const { refusal, harness } = run;
  const refused = refusal?.harness === 'kimi' && refusal.goal === run.goal;
  // Older status replies advertise capabilities but omit the tick's refusal.
  const profileOnly =
    !refusal &&
    harness?.name === 'kimi' &&
    Array.isArray(harness.capabilities) &&
    !harness.capabilities.includes('continuation') &&
    !['complete', 'failed', 'aborted', 'superseded', 'none'].includes(run.status);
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
  return engineSuccess(report);
}
