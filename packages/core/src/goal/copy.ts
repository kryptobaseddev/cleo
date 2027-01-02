/**
 * The store's full copy of every goal (T16589).
 *
 * The goal runtime works on files. {@link copyGoals} takes each goal through the
 * runtime's own export into `tasks_goal` and `tasks_goal_file`, so that a deleted
 * folder loses nothing and a backup of `cleo.db` carries the goal.
 * {@link restoreGoal} hands the stored bytes back to the runtime's import. CLEO
 * writes no goal file itself.
 *
 * The runtime always writes its file first and the store follows, one goal in one
 * transaction: a copy that dies leaves the store one state behind, never half
 * written, and the goal still counts as changed (`copy-stamp.ts`). A worse reading
 * never replaces a better copy: the store keeps its own and says so.
 *
 * Each folder has rows of its own. A goal that is in two checkouts is stored twice:
 * CLEO neither chooses between them nor joins them.
 *
 * @module @cleocode/core/goal/copy
 * @task T16589
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { GoalContract, GoalFileCopy, GoalKind, GoalRunCopy } from '@cleocode/contracts';
import {
  type EngineResult,
  engineError,
  engineSuccess,
} from '@cleocode/contracts/engine-result.js';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { and, eq, gte, inArray, sql } from 'drizzle-orm';
import type { NodeSQLiteDatabase } from 'drizzle-orm/node-sqlite';
import { z } from 'zod';
import { getLogger } from '../logger.js';
import { allocateScratch, getProjectRoot, goalCheckouts, releaseScratch } from '../paths.js';
import { resolveStoreOwnerRoot } from '../project-scope.js';
import { type AbandonableLock, acquireAbandonableLock } from '../store/lock.js';
import { tasksGoal, tasksGoalFile } from '../store/schema/goal.js';
import { jsonbText } from '../store/schema/jsonb.js';
import { getDb } from '../store/sqlite.js';
import { mergeFiles, type ReadFile } from './copy-merge.js';
import {
  type CopiedGoal,
  clearCopyHolder,
  copiedStamps,
  freeDeadCopyLock,
  GOAL_COPY_LOCK_STALE_MS,
  goalCopyLock,
  goalFolders,
  hasUnreadGoals,
  noteCopyHolder,
  saveCopiedStamps,
} from './copy-stamp.js';
import { isNamed, openGoals, storedBody } from './current.js';
import { archiveDirectories } from './draft-paths.js';
import { storeHarnessGoals } from './harness-copy.js';
import {
  contractOf,
  goalRowId,
  goalStatusOf,
  holdsGoal,
  parseRun,
  type RunFile,
  readRun,
  runCopy,
} from './run-file.js';
import { exportGoal, importGoal } from './runtime.js';

/** Bytes per stored part: a growing ledger rewrites at most this much per change. */
export const PART_BYTES = 64 * 1024;

/** shortcut: a larger file is named as not copied, with its size. Raise it when evidence needs it. */
const MAX_FILE_BYTES = 32 * 1024 * 1024;

/** The files an export lists apart from the others. */
const PRIMARY_FILES: readonly string[] = [
  'decisions.jsonl',
  'goal.yaml',
  'ledger.jsonl',
  'run.json',
];

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

const rawFile = z.object({ base64: z.string(), bytes: z.number(), sha256: z.string() });
/** `cleo-goal-export` v1. Of the head a newer runtime adds, only what the files do not say is read. */
const goalBundle = z.object({
  format: z.literal('cleo-goal-export'),
  goals: z.array(
    z.object({
      slug: z.string(),
      rootKind: z.string(),
      dir: z.string(),
      primary: z.record(z.string(), rawFile.nullable()),
      head: z
        .object({ endedBy: z.string().nullable(), damage: z.string().nullable().optional() })
        .optional(),
      files: z.array(
        z.union([
          z.object({ path: z.string(), symlink: z.string() }),
          rawFile.extend({ path: z.string() }),
        ]),
      ),
    }),
  ),
});
type ExportedGoal = z.infer<typeof goalBundle>['goals'][number];

/** What the copy of one goal did. */
export interface GoalCopyResult {
  /** The goal. */
  readonly slug: string;
  /** The stored row, or `null` when the goal could not be read. */
  readonly id: string | null;
  /**
   * `older`: the store holds a later state of this run. `shadowed`: a draft the
   * runtime does not read, because the project's current store has the same name.
   * Neither is copied.
   */
  readonly state: 'stored' | 'unchanged' | 'older' | 'shadowed' | 'failed';
  /** Files that are not in the copy, each with its size. */
  readonly notStored: readonly { readonly path: string; readonly bytes: number }[];
  /** Files where the store keeps a fuller version than the one on disk. */
  readonly kept: readonly string[];
  /** Why the copy is behind the folder, or failed. */
  readonly problem?: string;
}

/** Every file of an exported goal by its path. */
function readExported(goal: ExportedGoal): Map<string, ReadFile> {
  const files = new Map<string, ReadFile>();
  const primary = Object.entries(goal.primary).flatMap(([path, raw]) =>
    raw ? [{ path, ...raw }] : [],
  );
  for (const file of [...primary, ...goal.files]) {
    const { path } = file;
    if ('symlink' in file) {
      const bytes = Buffer.alloc(0);
      const listed = { path, bytes: 0, sha256: sha256(bytes), parts: 0, symlink: file.symlink };
      files.set(path, { listed, bytes });
      continue;
    }
    const bytes = Buffer.from(file.base64, 'base64');
    if (bytes.length !== file.bytes || sha256(bytes) !== file.sha256) {
      // @sync-invariant none:local-only a damaged export; the goal stays marked as changed
      throw new Error(`The export of ${goal.slug} is damaged at ${path}`);
    }
    const listed = { path, bytes: bytes.length, sha256: file.sha256 };
    files.set(path, {
      listed:
        bytes.length > MAX_FILE_BYTES
          ? { ...listed, parts: 0, omitted: true }
          : { ...listed, parts: Math.ceil(bytes.length / PART_BYTES) },
      bytes,
    });
  }
  return files;
}

/** The exports of one name at one moment: read again when the runtime wrote a run meanwhile. */
function readSettled(root: string, slug: string): ExportedGoal[] {
  for (let attempt = 0; ; attempt++) {
    const reply = exportGoal(root, slug);
    if (!reply.success) {
      // @sync-invariant none:local-only the runtime gave no export; the goal stays marked as changed
      throw new Error(reply.error.message);
    }
    const { goals } = goalBundle.parse(reply.data);
    const settled = goals.every(({ dir, primary }) => {
      const path = join(root, dir, 'run.json');
      const now = existsSync(path) ? sha256(readFileSync(path)) : undefined;
      return now === primary['run.json']?.sha256;
    });
    if (settled) return goals;
    if (attempt === 2) {
      // @sync-invariant none:local-only the next turn end copies the goal again; nothing is written
      throw new Error('The goal changed while CLEO read it');
    }
  }
}

/** The tasks a contract names or proves. */
export function tasksOf(contract: GoalContract): string[] {
  const proven = contract.criteria.flatMap((c) => c.proves ?? []).map((ref) => ref.split('#')[0]);
  const named = contract.cleo?.tasks.map((task) => task.id) ?? [];
  return [...new Set([...named, ...proven])].filter((id): id is string => !!id).sort();
}

/** The row of a goal folder: one per run, and one per owner text of a draft. */
function goalIdOf(
  slug: string,
  folder: string,
  run: RunFile | null,
  contract: GoalContract | undefined,
): string {
  if (run) return goalRowId(slug, run.runId, folder);
  const text = contract?.intent.verbatim;
  const draft = text === undefined ? 'unreadable' : sha256(Buffer.from(text)).slice(0, 12);
  return goalRowId(slug, `draft-${draft}`, folder);
}

/** The stored runs of a goal in one checkout. */
function runsOf(db: Pick<NodeSQLiteDatabase, 'select'>, root: string, slug: string) {
  return db
    .select({
      id: tasksGoal.idempotencyKey,
      status: tasksGoal.status,
      goalKind: jsonbText<GoalKind>(sql`${tasksGoal.goalKind}`),
      run: jsonbText<GoalRunCopy | null>(sql`${tasksGoal.run}`),
    })
    .from(tasksGoal)
    .all()
    .flatMap(({ goalKind: kind, run, ...row }) =>
      kind.kind === 'contract' && kind.slug === slug && kind.root === root && kind.runId && run
        ? [{ ...row, kind, run }]
        : [],
    )
    .sort((a, b) => b.run.startedAt - a.run.startedAt);
}

/** The run in an export. One the runtime calls damaged may be unreadable. */
function runIn(goal: ExportedGoal, text: string | undefined): RunFile | null {
  if (text === undefined) return null;
  try {
    return parseRun(text);
  } catch (error) {
    if (goal.head?.damage) return null;
    throw error;
  }
}

/** Write one file's changed parts, and drop the parts it no longer has. */
export function writeParts(
  tx: Pick<NodeSQLiteDatabase, 'select' | 'insert' | 'delete'>,
  id: string,
  file: ReadFile,
): void {
  const { path, parts } = file.listed;
  const held = new Map(
    tx
      .select({ part: tasksGoalFile.part, sha256: tasksGoalFile.sha256 })
      .from(tasksGoalFile)
      .where(and(eq(tasksGoalFile.goalId, id), eq(tasksGoalFile.path, path)))
      .all()
      .map((row) => [row.part, row.sha256]),
  );
  for (let part = 0; part < parts; part++) {
    const body = file.bytes.subarray(part * PART_BYTES, (part + 1) * PART_BYTES);
    const hash = sha256(body);
    if (held.get(part) === hash) continue;
    tx.insert(tasksGoalFile)
      .values({ id: `${id}/${path}#${part}`, goalId: id, path, part, body, sha256: hash })
      .onConflictDoUpdate({ target: tasksGoalFile.id, set: { body, sha256: hash } })
      .run();
  }
  tx.delete(tasksGoalFile)
    .where(
      and(
        eq(tasksGoalFile.goalId, id),
        eq(tasksGoalFile.path, path),
        gte(tasksGoalFile.part, parts),
      ),
    )
    .run();
}

/** Copy one exported goal in one transaction. */
async function copyExported(root: string, goal: ExportedGoal): Promise<GoalCopyResult> {
  const { slug, dir, rootKind } = goal;
  const read = readExported(goal);
  const text = (path: string): string | undefined => read.get(path)?.bytes.toString('utf8');
  const runText = text('run.json');
  const run = runIn(goal, runText);
  const damage = goal.head?.damage ?? null;
  const folder = join(root, dir);
  const contract = (await contractOf(root, slug, run, text))?.contract;
  const { parseContract } = await import('./contract/parse.js');
  const readable =
    parseContract(text('goal.yaml') ?? '', { slug, projectRoot: root }).contract !== undefined;
  const runId = run?.runId ?? null;
  const db = (await getDb(root)) as NodeSQLiteDatabase;
  // A run.json nobody can read does not say which run it was: the last one of this folder.
  const id =
    runText !== undefined && !run
      ? runsOf(db, root, slug).find(({ kind }) => kind.dir === dir)?.id
      : goalIdOf(slug, folder, run, contract);
  if (id === undefined) {
    // @sync-invariant none:local-only nothing readable to store; the goal stays marked as changed
    throw new Error(`${damage}, and the store holds no earlier copy of ${folder}`);
  }

  return db.transaction(
    // @sync-invariant none:local-only a goal's rows stay on this device
    (tx): GoalCopyResult => {
      const stored = tx
        .select({
          goalKind: jsonbText<GoalKind>(sql`${tasksGoal.goalKind}`),
          title: tasksGoal.title,
          intent: tasksGoal.intent,
          turnBudget: tasksGoal.turnBudget,
          run: jsonbText<GoalRunCopy | null>(sql`${tasksGoal.run}`),
          files: jsonbText<GoalFileCopy[] | null>(sql`${tasksGoal.files}`),
          revision: tasksGoal.revision,
        })
        .from(tasksGoal)
        .where(eq(tasksGoal.idempotencyKey, id))
        .get();
      const storedKind = stored?.goalKind.kind === 'contract' ? stored.goalKind : null;
      const knownEnd = stored?.run?.status === run?.status ? stored?.run?.endedBy : null;
      const endedBy = goal.head?.endedBy ?? knownEnd ?? null;
      const copy = runCopy(run, contract, stored?.run ?? null, endedBy);
      const storedRevision = stored?.run?.engineRevision ?? 0;
      if (stored && !damage && storedRevision > copy.engineRevision) {
        const problem = `the store holds revision ${storedRevision}, the folder revision ${copy.engineRevision}`;
        return { slug, id, state: 'older', notStored: [], kept: [], problem };
      }

      const merged = mergeFiles(stored?.files ?? [], read, {
        readable,
        damaged: damage !== null,
        sha256,
        bodyOf: (path) => storedBody(tx, id, path),
      });
      const notStored = [...read.values()]
        .filter(({ listed }) => listed.omitted)
        .map(({ listed: { path, bytes } }) => ({ path, bytes }));
      const problem = damage
        ? `the goal on disk is damaged (${damage}); its files are stored apart from any good copy`
        : contract
          ? undefined
          : 'its contract cannot be read; the stored text stays';
      const result = {
        slug,
        id,
        notStored,
        kept: damage ? [] : merged.kept,
        ...(problem && { problem }),
      };
      const sameEnd = endedBy === (stored?.run?.endedBy ?? null);
      if (stored && merged.writes.length === 0 && (damage || sameEnd))
        return { ...result, state: 'unchanged' };
      const now = new Date().toISOString();
      if (stored && damage) {
        for (const file of merged.writes) writeParts(tx, id, file);
        const revision = stored.revision + 1;
        tx.update(tasksGoal)
          .set({ files: [...merged.files], revision, updatedAt: now })
          .where(eq(tasksGoal.idempotencyKey, id))
          .run();
        return { ...result, state: 'stored' };
      }

      for (const file of merged.writes) writeParts(tx, id, file);
      const status = goalStatusOf(copy);
      const goalKind: GoalKind = {
        kind: 'contract',
        slug,
        runId,
        tasks: contract ? tasksOf(contract) : (storedKind?.tasks ?? []),
        root,
        dir,
        rootKind,
      };
      const values = {
        goalKind,
        title: contract?.title ?? stored?.title ?? null,
        intent: contract?.intent.verbatim ?? stored?.intent ?? '',
        criteria: copy.criteria.map((c) => c.statement),
        status,
        turnBudget: contract?.budget.turns ?? stored?.turnBudget ?? 0,
        turnsUsed: copy.turn,
        pausedReason: status === 'paused' ? copy.status : null,
        run: copy,
        files: [...merged.files],
        revision: (stored?.revision ?? 0) + 1,
        updatedAt: now,
      };
      tx.insert(tasksGoal)
        .values({
          idempotencyKey: id,
          createdAt: run?.createdAt ? new Date(run.createdAt).toISOString() : now,
          ...values,
        })
        .onConflictDoUpdate({ target: tasksGoal.idempotencyKey, set: values })
        .run();
      if (run) endReplacedRuns(tx, root, slug, now);
      return { ...result, state: 'stored' };
    },
    { behavior: 'immediate' },
  );
}

/**
 * End the runs of this checkout whose folder is gone or an archive, once a later run
 * or a later place of the same run is stored. The engine's start time decides which
 * run is later, not the time of the copy.
 */
// @sync-invariant none:local-only a goal's rows stay on this device, with the runs they replace
function endReplacedRuns(
  tx: Pick<NodeSQLiteDatabase, 'select' | 'update'>,
  root: string,
  slug: string,
  now: string,
): void {
  const runs = runsOf(tx, root, slug);
  const replaced = runs
    .filter(
      ({ id, status, kind, run }) =>
        (status === 'active' || status === 'paused') &&
        (kind.rootKind.endsWith('archive') || !holdsGoal(join(root, kind.dir), kind.runId)) &&
        runs.some((later) =>
          later.kind.runId === kind.runId
            ? later.id !== id && later.run.engineRevision >= run.engineRevision
            : run.startedAt > 0 && later.run.startedAt > run.startedAt,
        ),
    )
    .map(({ id }) => id);
  if (replaced.length === 0) return;
  tx.update(tasksGoal)
    .set({ status: 'abandoned', pausedReason: null, updatedAt: now })
    .where(inArray(tasksGoal.idempotencyKey, replaced))
    .run();
}

/** Name how far the stored copy of a goal is behind when the folder could not be read. */
async function behind(root: string, slug: string, dir: string, cause: string): Promise<string> {
  try {
    const run = parseRun(readFileSync(join(root, dir, 'run.json'), 'utf8'));
    const held = (await storedRevisionOf(root, slug, run.runId)) ?? 'none';
    return `copy behind (stored revision ${held}, on disk ${run.revision ?? 0}): ${cause}`;
  } catch {
    return `copy behind: ${cause}`;
  }
}

/** What a reader must know about a goal whose copy is not whole; `undefined` when it is. */
function gapOf({ problem, kept, notStored }: GoalCopyResult): string | undefined {
  const gaps = [
    ...(problem ? [problem] : []),
    ...kept.map((path) => `the store keeps its own ${path}; the one on disk is shorter or differs`),
    ...notStored.map((file) => `${file.path} is too large (${file.bytes} bytes)`),
  ];
  return gaps.length > 0 ? gaps.join('; ') : undefined;
}

/** How long a command waits for a copy that already runs. */
export const COPY_WAIT_MS = 8_000;

/** Take the project's copy lock; `null` when another process still copies after the wait. */
async function lockCopy(root: string, wait: number): Promise<AbandonableLock | null> {
  const until = Date.now() + wait;
  for (;;) {
    freeDeadCopyLock(root);
    try {
      const lock = await acquireAbandonableLock(goalCopyLock(root), {
        stale: GOAL_COPY_LOCK_STALE_MS,
        update: 10_000,
        retries: 0,
        // The transaction and the revision check protect the rows without the lock.
        onCompromised: () => {},
      });
      noteCopyHolder(root);
      return lock;
    } catch {
      if (Date.now() >= until) return null;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

/** How {@link copyGoals} chooses and waits. */
export interface CopyGoalsOptions {
  /** Copy this goal even when its files look unchanged. */
  readonly slug?: string;
  /** Milliseconds to wait for a copy that already runs. */
  readonly wait?: number;
}

/**
 * Copy every goal that changed since the last copy into the store, those set in a
 * harness itself too. One goal that
 * cannot be read never stops the others, and stays marked as changed.
 *
 * @param projectRoot - Project root (default: resolved).
 * @param options - One goal only, and whether to wait for a running copy.
 * @returns One result per goal looked at, or `null` when another process holds the copy.
 */
export async function copyGoals(
  projectRoot?: string,
  options: CopyGoalsOptions = {},
): Promise<GoalCopyResult[] | null> {
  const root = realpathSync(projectRoot ?? getProjectRoot());
  const changedFolders = async (copied: ReadonlyMap<string, CopiedGoal>) =>
    (await goalFolders(root)).filter(({ slug, dir, stamp }) =>
      options.slug === undefined ? copied.get(dir)?.stamp !== stamp : slug === options.slug,
    );
  const unread = options.slug === undefined && (await hasUnreadGoals(root));
  if (!unread && (await changedFolders(copiedStamps(root))).length === 0) return [];
  const lock = await lockCopy(root, options.wait ?? 0);
  if (!lock) return null;
  try {
    const copied = new Map(copiedStamps(root));
    const results: GoalCopyResult[] = [];
    const folders = await changedFolders(copied);
    for (const slug of new Set(folders.map((folder) => folder.slug))) {
      const mine = folders.filter((folder) => folder.slug === slug);
      try {
        const exported = readSettled(root, slug);
        const live = exported.some((goal) => goal.rootKind === 'canonical');
        for (const goal of exported) {
          const shadowed = live && goal.rootKind === 'legacy' && !goal.primary['run.json'];
          const result: GoalCopyResult = shadowed
            ? {
                slug,
                id: null,
                state: 'shadowed',
                notStored: [],
                kept: [],
                problem: `the draft in ${goal.dir} is not copied: the runtime reads the one in the current store`,
              }
            : await copyExported(root, goal);
          results.push(result);
          const folder = mine.find(({ dir }) => dir === goal.dir);
          const gap = gapOf(result);
          if (folder) copied.set(folder.dir, { stamp: folder.stamp, ...(gap && { gap }) });
        }
        // After the commit, and per goal: a copy that dies keeps what it finished.
        saveCopiedStamps(root, copied);
      } catch (error) {
        const cause = error instanceof Error ? error.message : String(error);
        const problem = await behind(root, slug, mine[0]?.dir ?? '', cause);
        results.push({ slug, id: null, state: 'failed', notStored: [], kept: [], problem });
        getLogger('goal').warn({ slug, problem }, 'goal not copied into the store');
      }
      // An export blocks this thread: let the lock refresh before the next one.
      await new Promise((resolve) => setImmediate(resolve));
    }
    if (unread)
      for (const id of await storeHarnessGoals(root))
        results.push({ slug: id, id, state: 'stored', notStored: [], kept: [] });
    return results;
  } finally {
    clearCopyHolder(root);
    await lock.release().catch(() => lock.abandon());
  }
}

/**
 * Store goals the list names that have no folder (T16651): those set in a harness, and
 * those of which only the stored copy is left.
 */
async function copyListed(
  here: string,
  { slug = '', wait }: CopyGoalsOptions,
): Promise<GoalCopyResult[] | null> {
  const results: GoalCopyResult[] = [];
  for (const { id, root, inHarness } of (await openGoals(here)).filter((goal) =>
    isNamed(goal, slug),
  )) {
    const copied = inHarness ? await copyGoals(root, { wait }) : [];
    if (copied === null) return null;
    const mine = copied.find((goal) => goal.id === id);
    const held = mine !== undefined || (await isRowStored(here, id));
    results.push({
      slug,
      id,
      state: mine ? 'stored' : held ? 'unchanged' : 'failed',
      notStored: [],
      kept: [],
      ...(!held && { problem: 'its session could not be read to the end' }),
    });
  }
  return results;
}

/** Whether the store has this row. */
async function isRowStored(root: string, id: string): Promise<boolean> {
  const db = (await getDb(root)) as NodeSQLiteDatabase;
  const row = db
    .select({ id: tasksGoal.idempotencyKey })
    .from(tasksGoal)
    .where(eq(tasksGoal.idempotencyKey, id))
    .get();
  return row !== undefined;
}

/**
 * {@link copyGoals} for every checkout of the project that has goals (T16656).
 *
 * @param checkout - The checkout the caller stands in.
 * @param options - As for {@link copyGoals}. A goal that is in this checkout is copied from
 *   here only, else from wherever it is.
 * @returns One result per goal looked at, or `null` when another process holds the copy.
 */
export async function copyGoalsEverywhere(
  checkout: string,
  options: CopyGoalsOptions = {},
): Promise<GoalCopyResult[] | null> {
  const here = realpathSync(checkout);
  const results: GoalCopyResult[] = [];
  for (const root of new Set([here, ...goalCheckouts(here)])) {
    const copied = await copyGoals(root, options);
    if (copied === null) return null;
    results.push(...copied);
    if (options.slug !== undefined && root === here && copied.length > 0) break;
  }
  if (options.slug !== undefined && results.length === 0) return copyListed(here, options);
  return results;
}

/**
 * Whether the store already holds this checkout's state of a run or a later one.
 *
 * @param projectRoot - Project root.
 * @param slug - The goal.
 * @param runId - The run.
 * @param revision - The engine's revision of it.
 * @returns `true` when a copy would add nothing.
 */
export async function isGoalStored(
  projectRoot: string,
  slug: string,
  runId: string,
  revision: number,
): Promise<boolean> {
  const held = await storedRevisionOf(realpathSync(projectRoot), slug, runId);
  return held !== undefined && held >= revision;
}

/** The engine revision this checkout's stored copy of a run is at. */
async function storedRevisionOf(
  root: string,
  slug: string,
  runId: string,
): Promise<number | undefined> {
  const runs = runsOf((await getDb(root)) as NodeSQLiteDatabase, root, slug);
  const held = runs.filter(({ kind }) => kind.runId === runId);
  return held.length > 0 ? Math.max(...held.map(({ run }) => run.engineRevision)) : undefined;
}

/** What {@link restoreGoal} gave back. */
export interface GoalRestoreResult {
  /** The checkout it went into. */
  readonly root: string;
  /** The goal's folder. */
  readonly dir: string;
  /** Files that were too large to copy, so they are not restored. */
  readonly notStored: readonly { readonly path: string; readonly bytes: number }[];
  /** Files of which the store holds a second version; the fuller one was restored. */
  readonly otherVersions: readonly string[];
}

/**
 * Why a goal must not be written into `folder`, or `null`: another run, another
 * contract or work the store does not hold is there. An old run beside a new
 * contract would drive the wrong goal.
 */
function occupied(
  folder: string,
  runId: string | null,
  revision: number,
  contractHash: string | undefined,
): string | null {
  const contract = join(folder, 'goal.yaml');
  if (existsSync(join(folder, 'run.json'))) {
    const there = readRun(folder);
    if (!there) return 'its run.json cannot be read; move the folder aside first';
    if (there.runId !== runId) return 'another run is there';
    const onDisk = there.revision ?? 0;
    return revision > onDisk
      ? null
      : `it is at revision ${onDisk} there, and the store holds revision ${revision}`;
  }
  if (!existsSync(contract) || sha256(readFileSync(contract)) === contractHash) return null;
  return 'another contract is there';
}

/** The archive folder that holds a run, in any checkout CLEO knows of it. */
async function archivedIn(roots: readonly string[], slug: string, runId: string) {
  for (const root of new Set(roots)) {
    if (!existsSync(root)) continue;
    for (const archive of await archiveDirectories(root))
      if (holdsGoal(join(archive, slug), runId)) return join(archive, slug);
  }
  return null;
}

/**
 * Give a stored goal back to the runtime, which writes its files and refuses to
 * replace a newer run. It goes into the project's main checkout, never into a
 * worktree. Nothing is handed over when the run has ended or is archived, when
 * its own folder in another checkout still has a goal, when the store has only damaged files, when the folder holds another goal or newer
 * work, or when a stored file does not match its hash.
 *
 * @param id - The stored goal's id.
 * @param projectRoot - Project root (default: resolved).
 * @returns The goal's folder and what the copy never held, or why nothing was restored.
 */
export async function restoreGoal(
  id: string,
  projectRoot?: string,
): Promise<EngineResult<GoalRestoreResult>> {
  const root = realpathSync(projectRoot ?? getProjectRoot());
  const db = (await getDb(root)) as NodeSQLiteDatabase;
  const read = db.transaction((tx) => {
    const goal = tx
      .select({
        goalKind: jsonbText<GoalKind>(sql`${tasksGoal.goalKind}`),
        status: tasksGoal.status,
        run: jsonbText<GoalRunCopy | null>(sql`${tasksGoal.run}`),
        files: jsonbText<GoalFileCopy[] | null>(sql`${tasksGoal.files}`),
      })
      .from(tasksGoal)
      .where(eq(tasksGoal.idempotencyKey, id))
      .get();
    const bodies = new Map(
      (goal?.files ?? []).map(({ path }) => [path, storedBody(tx, id, path)] as const),
    );
    return { goal, bodies };
  });
  if (read.goal?.goalKind.kind !== 'contract' || !read.goal.files) {
    // @sync-invariant none:input-shape no such stored goal; nothing is written
    return engineError('E_NOT_FOUND', `The store holds no copy of ${id}`, {
      exitCode: ExitCode.NOT_FOUND,
      fix: 'cleo goal status',
    });
  }
  const { slug, runId, dir, rootKind } = read.goal.goalKind;
  const target = realpathSync(resolveStoreOwnerRoot(root));
  const folder = join(target, dir);
  const followed = join(read.goal.goalKind.root, dir);
  const contractHash = read.goal.files.find((file) => file.path === 'goal.yaml')?.sha256;
  const { run, status, goalKind } = read.goal;
  const over = run && ['complete', 'aborted', 'superseded'].includes(run.status);
  const archived = runId && (await archivedIn([target, goalKind.root, root], slug, runId));
  const refusal = run?.ended
    ? `it was ended by ${run.ended.by}`
    : over
      ? `its run is ${run.status}; only an unfinished run can go on`
      : status !== 'active' && status !== 'paused'
        ? 'a later run replaced it'
        : archived || rootKind.endsWith('archive')
          ? `it is archived in ${archived || followed}`
          : followed !== folder &&
              ['goal.yaml', 'run.json'].some((name) => existsSync(join(followed, name)))
            ? `${followed} still has ${holdsGoal(followed, runId) ? 'this goal' : 'another run of it'}`
            : occupied(folder, runId, run?.engineRevision ?? 0, contractHash);
  if (refusal) {
    // @sync-invariant none:local-only two goal folders on this device; nothing is written
    return engineError('E_GOAL_FOLDER_TAKEN', `${id} was not restored to ${folder}: ${refusal}`, {
      exitCode: ExitCode.VALIDATION_ERROR,
      fix: `Look at the folder first: ${relative(target, folder)}. The stored copy is unchanged.`,
    });
  }
  const core = runId ? 'run.json' : 'goal.yaml';
  if (!read.goal.files.some(({ path }) => path === core)) {
    // @sync-invariant none:local-only the store never got a good copy; nothing is written
    return engineError('E_GOAL_COPY_DAMAGED', `The store holds only damaged files of ${id}`, {
      exitCode: ExitCode.VALIDATION_ERROR,
      fix: 'Restore a backup of this store that holds the goal: cleo restore backup --help',
    });
  }
  const primary: Record<string, z.infer<typeof rawFile> | null> = Object.fromEntries(
    PRIMARY_FILES.map((name) => [name, null]),
  );
  const files: ExportedGoal['files'] = [];
  const notStored: { path: string; bytes: number }[] = [];
  const otherVersions: string[] = [];
  for (const { path, bytes, sha256: hash, symlink, omitted, variantOf } of read.goal.files) {
    if (variantOf !== undefined) {
      otherVersions.push(variantOf);
      continue;
    }
    if (omitted) {
      notStored.push({ path, bytes });
      continue;
    }
    if (symlink !== undefined) {
      files.push({ path, symlink });
      continue;
    }
    const body = read.bodies.get(path) ?? Buffer.alloc(0);
    if (sha256(body) !== hash) {
      // @sync-invariant none:input-shape a damaged or partial copy never reaches the runtime
      return engineError(
        'E_GOAL_COPY_DAMAGED',
        `The stored copy of ${id} is damaged or incomplete at ${path}; nothing was written`,
        {
          exitCode: ExitCode.VALIDATION_ERROR,
          fix: 'Restore a backup of this store that holds the goal: cleo restore backup --help',
        },
      );
    }
    const raw = { base64: body.toString('base64'), bytes, sha256: hash };
    if (PRIMARY_FILES.includes(path)) primary[path] = raw;
    else files.push({ path, ...raw });
  }
  const scratch = allocateScratch({ owner: 'goal/restore', purpose: 'bundle' });
  try {
    const bundle = join(scratch, 'goal.json');
    writeFileSync(
      bundle,
      JSON.stringify({
        schemaVersion: 1,
        format: 'cleo-goal-export',
        scope: { slug },
        roots: [],
        goals: [{ slug, rootKind, dir, primary, files }],
      }),
      { mode: 0o600 },
    );
    const imported = importGoal(target, slug, bundle);
    return imported.success
      ? engineSuccess({ root: target, dir: folder, notStored, otherVersions })
      : imported;
  } finally {
    releaseScratch(scratch);
  }
}
