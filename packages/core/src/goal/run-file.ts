/**
 * What CLEO reads of a run: its run.json and the contract it locked (T16589).
 *
 * @module @cleocode/core/goal/run-file
 * @task T16589
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GoalContract, GoalRunCopy, GoalStatus } from '@cleocode/contracts';
import { z } from 'zod';

/** The part of the runtime's run.json that CLEO reads. Other fields are ignored. */
const runFile = z.object({
  title: z.string().optional(),
  runId: z.string().min(1),
  lock: z.string().optional(),
  status: z.string().min(1),
  reason: z.string().optional(),
  revision: z.number().int().nonnegative().optional(),
  updatedAt: z.number(),
  createdAt: z.number().optional(),
  turn: z.number().int().nonnegative(),
  sessionID: z.string().optional(),
  harness: z.object({ name: z.string() }).optional(),
  bound: z.object({ harness: z.string(), sessionID: z.string() }).optional(),
  criteria: z.record(
    z.string(),
    z.object({
      status: z.string(),
      from: z.object({ goal: z.string() }).optional().catch(undefined),
    }),
  ),
  progress: z.object({ next: z.string().optional() }).optional(),
  /** Where its criteria went in a split or combine, from CLEO Goal 0.16 on. */
  became: z
    .array(
      z.object({
        goal: z.string(),
        run: z.string().default(''),
        criteria: z.record(z.string(), z.string()).default({}),
      }),
    )
    .optional()
    .catch(undefined),
});
/** One run as its run.json records it. */
export type RunFile = z.infer<typeof runFile>;

/** The session CLEO Goal names for a goal made by a split or combine that nobody took yet. */
const UNHELD = 'unheld:';

const goalsIn = (places: readonly ({ readonly goal: string } | undefined)[]): string[] => [
  ...new Set(places.flatMap((place) => place?.goal ?? [])),
];

/**
 * The id of a stored goal. Every folder has rows of its own, so the copy of one
 * checkout never touches that of another.
 *
 * @param slug - The goal.
 * @param state - Its run id, or `draft-…` for one that never ran.
 * @param folder - Real path of the goal folder.
 * @returns The row id.
 */
export function goalRowId(slug: string, state: string, folder: string): string {
  return `${slug}:${state}:${createHash('sha256').update(folder).digest('hex').slice(0, 12)}`;
}

/**
 * Read a run.json.
 *
 * @param text - Its text.
 * @returns The run. Throws when it is not one.
 */
export function parseRun(text: string): RunFile {
  return runFile.parse(JSON.parse(text));
}

/**
 * The run in a goal folder.
 *
 * @param folder - The goal folder.
 * @returns The run, or `null` when there is none or it cannot be read.
 */
export function readRun(folder: string): RunFile | null {
  try {
    return parseRun(readFileSync(join(folder, 'run.json'), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Whether a folder holds the files of a goal.
 *
 * @param folder - The goal folder.
 * @param runId - The run, or `null` for a draft.
 * @returns `true` when that run, or a draft that never ran, is there.
 */
export function holdsGoal(folder: string, runId: string | null): boolean {
  if (runId !== null) return readRun(folder)?.runId === runId;
  return existsSync(join(folder, 'goal.yaml')) && !existsSync(join(folder, 'run.json'));
}

/**
 * Whether a run ended its goal: met, given up by the owner or replaced. An aborted
 * run whose end is not known to be the owner's leaves the goal open, as does every
 * state CLEO does not know. `cleo goal end` ends a goal in any state.
 *
 * @param run - The run.
 * @returns `true` when the goal is history.
 */
export function endsGoal(run: Pick<GoalRunCopy, 'status' | 'endedBy' | 'ended'>): boolean {
  if (run.ended) return true;
  if (run.status === 'aborted') return run.endedBy === 'owner';
  return run.status === 'complete' || run.status === 'superseded';
}

/** A moment as a reader needs it: UTC, to the minute. */
export const minuteOf = (at: number): string => `${new Date(at).toISOString().slice(0, 16)}Z`;

/**
 * CLEO's own state for a runtime state. A run that stopped short of the goal leaves it open.
 *
 * @param run - The run.
 * @returns The state of the goal's row.
 */
export function goalStatusOf(run: Pick<GoalRunCopy, 'status' | 'endedBy' | 'ended'>): GoalStatus {
  if (endsGoal(run)) return run.status === 'complete' ? 'satisfied' : 'abandoned';
  return ['running', 'waiting', 'verifying'].includes(run.status) ? 'active' : 'paused';
}

/**
 * The facts of a run. Statements the contract does not give come from the stored copy.
 *
 * @param run - The run, or `null` for a draft.
 * @param contract - Its contract, when it can be read.
 * @param stored - The stored copy of the same run.
 * @param endedBy - Who ended the run, when the runtime says.
 * @returns The facts as the store keeps them.
 */
export function runCopy(
  run: RunFile | null,
  contract: GoalContract | undefined,
  stored: GoalRunCopy | null,
  endedBy: string | null,
): GoalRunCopy {
  const listed = contract
    ? [...contract.criteria, ...contract.invariants]
    : (stored?.criteria ?? []);
  const statements = new Map(listed.map((c) => [c.id, c]));
  const ids = new Set([...statements.keys(), ...Object.keys(run?.criteria ?? {})]);
  const session = run?.bound?.sessionID ?? run?.sessionID ?? null;
  const unheld = session?.startsWith(UNHELD) === true;
  const from = goalsIn(Object.values(run?.criteria ?? {}).map((criterion) => criterion.from));
  const became = goalsIn(run?.became ?? []);
  // Work after the end opens the goal again.
  const ended = (run?.revision ?? 0) <= (stored?.ended?.revision ?? -1) ? stored?.ended : undefined;
  return {
    status: run?.status ?? 'draft',
    engineRevision: run?.revision ?? 0,
    turn: run?.turn ?? 0,
    harness: unheld ? null : (run?.bound?.harness ?? run?.harness?.name ?? null),
    harnessSessionId: unheld ? null : session,
    criteria: [...ids].map((id) => ({
      id,
      statement: statements.get(id)?.statement ?? '',
      ...(statements.get(id)?.proves?.length && { proves: statements.get(id)?.proves }),
      status: run?.criteria[id]?.status ?? 'unknown',
    })),
    next: run?.progress?.next ?? null,
    endedBy,
    startedAt: run?.createdAt ?? 0,
    updatedAt: run?.updatedAt ?? 0,
    ...(run?.reason && goalStatusOf({ status: run.status, endedBy }) === 'paused'
      ? { reason: run.reason }
      : {}),
    ...(ended && { ended }),
    ...(from.length > 0 && { from }),
    ...(became.length > 0 && { became }),
  };
}

/**
 * Whether a goal made by a split or combine still waits for the first session to take it.
 *
 * @param run - The run.
 * @returns `true` until somebody holds it.
 */
export const isUnheld = ({ status, harnessSessionId, from }: GoalRunCopy): boolean =>
  status === 'paused' && harnessSessionId === null && from !== undefined;

/** A contract as CLEO read it. */
export interface ReadContract {
  readonly contract: GoalContract;
  /** Keys of the file that have a value and that CLEO does not know. */
  readonly unread?: readonly string[];
}

/**
 * The contract a goal is judged by. A run has the one it locked, first the
 * snapshot named after its lock (an approved amendment writes a new one), as the
 * runtime reads it. An edited goal.yaml never stands in for it.
 *
 * @param root - Project root.
 * @param slug - The goal.
 * @param run - The run, or `null` for a draft.
 * @param text - The text of a file of the goal, `undefined` when there is none.
 * @returns The contract with the keys CLEO does not know, or `undefined` when none can be read.
 */
export async function contractOf(
  root: string,
  slug: string,
  run: RunFile | null,
  text: (path: string) => string | undefined,
): Promise<ReadContract | undefined> {
  const { parseContract } = await import('./contract/parse.js');
  const paths = run
    ? [
        `evidence/${run.runId}/contract-${run.lock}.yaml`,
        `evidence/${run.runId}/contract.yaml`,
        'goal.yaml',
      ]
    : ['goal.yaml'];
  for (const path of paths) {
    const { contract, unread, lock } = parseContract(text(path) ?? '', { slug, projectRoot: root });
    if (contract && (!run?.lock || lock === run.lock)) return { contract, unread };
  }
  return undefined;
}

/**
 * {@link contractOf} for a goal whose files are on disk.
 *
 * @param root - Project root.
 * @param slug - The goal.
 * @param folder - Its folder.
 * @param run - The run in it, or `null` for a draft.
 * @returns As {@link contractOf}.
 */
export function contractIn(
  root: string,
  slug: string,
  folder: string,
  run: RunFile | null,
): Promise<ReadContract | undefined> {
  return contractOf(root, slug, run, (path) => {
    const file = join(folder, path);
    return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
  });
}
