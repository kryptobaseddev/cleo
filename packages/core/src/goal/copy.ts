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
 * written, and the goal still counts as changed (`copy-stamp.ts`).
 *
 * @module @cleocode/core/goal/copy
 * @task T16589
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  GoalContract,
  GoalFileCopy,
  GoalKind,
  GoalRunCopy,
  GoalStatus,
} from '@cleocode/contracts';
import {
  type EngineResult,
  engineError,
  engineSuccess,
} from '@cleocode/contracts/engine-result.js';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { and, asc, eq, gte, sql } from 'drizzle-orm';
import type { NodeSQLiteDatabase } from 'drizzle-orm/node-sqlite';
import { z } from 'zod';
import { getLogger } from '../logger.js';
import { allocateScratch, getProjectRoot, releaseScratch } from '../paths.js';
import { type AbandonableLock, acquireAbandonableLock } from '../store/lock.js';
import { tasksGoal, tasksGoalFile } from '../store/schema/goal.js';
import { jsonbText } from '../store/schema/jsonb.js';
import { getDb } from '../store/sqlite.js';
import { parseContract } from './contract/parse.js';
import {
  copiedStamps,
  GOAL_COPY_LOCK_STALE_MS,
  goalCopyLock,
  goalFolders,
  saveCopiedStamps,
} from './copy-stamp.js';
import { exportGoal, importGoal } from './runtime.js';

/** Bytes per stored part: a growing ledger rewrites at most this much per change. */
const PART_BYTES = 64 * 1024;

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
/** `cleo-goal-export` v1. Fields a newer runtime adds are ignored: run.json has the same facts. */
const goalBundle = z.object({
  format: z.literal('cleo-goal-export'),
  goals: z.array(
    z.object({
      slug: z.string(),
      rootKind: z.string(),
      dir: z.string(),
      primary: z.record(z.string(), rawFile.nullable()),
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

const runFile = z.object({
  runId: z.string().min(1),
  status: z.string().min(1),
  revision: z.number().int().nonnegative().optional(),
  updatedAt: z.number(),
  createdAt: z.number().optional(),
  turn: z.number().int().nonnegative(),
  sessionID: z.string().optional(),
  harness: z.object({ name: z.string() }).optional(),
  bound: z.object({ harness: z.string(), sessionID: z.string() }).optional(),
  criteria: z.record(z.string(), z.object({ status: z.string() })),
  progress: z.object({ next: z.string().optional() }).optional(),
});
type RunFile = z.infer<typeof runFile>;

/** What the copy of one goal did. */
export interface GoalCopyResult {
  /** The goal. */
  readonly slug: string;
  /** The stored row, or `null` when the goal could not be read. */
  readonly id: string | null;
  /** `older`: the store holds a later state of this run, so nothing was copied. */
  readonly state: 'stored' | 'unchanged' | 'older' | 'failed';
  /** Files that are not in the copy, each with its size. */
  readonly notStored: readonly { readonly path: string; readonly bytes: number }[];
  /** Why the copy failed. */
  readonly problem?: string;
}

/** CLEO's own state for a runtime state. A run that stopped short of the goal leaves it open. */
function goalStatusOf(run: string): GoalStatus {
  if (run === 'complete') return 'satisfied';
  if (run === 'aborted' || run === 'superseded') return 'abandoned';
  return run === 'running' || run === 'waiting' || run === 'verifying' ? 'active' : 'paused';
}

/** One file of an export, checked against its own hash. */
interface ReadFile {
  readonly listed: GoalFileCopy;
  readonly bytes: Buffer;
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
    files.set(
      path,
      bytes.length > MAX_FILE_BYTES
        ? { listed: { ...listed, parts: 0, omitted: true }, bytes: Buffer.alloc(0) }
        : { listed: { ...listed, parts: Math.ceil(bytes.length / PART_BYTES) }, bytes },
    );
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
function tasksOf(contract: GoalContract): string[] {
  const proven = contract.criteria.flatMap((c) => c.proves ?? []).map((ref) => ref.split('#')[0]);
  const named = contract.cleo?.tasks.map((task) => task.id) ?? [];
  return [...new Set([...named, ...proven])].filter((id): id is string => !!id).sort();
}

function runCopy(run: RunFile | null, contract: GoalContract | undefined): GoalRunCopy {
  const listed = contract ? [...contract.criteria, ...contract.invariants] : [];
  const statements = new Map(listed.map((c) => [c.id, c.statement]));
  const ids = new Set([...statements.keys(), ...Object.keys(run?.criteria ?? {})]);
  return {
    status: run?.status ?? 'draft',
    engineRevision: run?.revision ?? 0,
    turn: run?.turn ?? 0,
    harness: run?.bound?.harness ?? run?.harness?.name ?? null,
    harnessSessionId: run?.bound?.sessionID ?? run?.sessionID ?? null,
    criteria: [...ids].map((id) => ({
      id,
      statement: statements.get(id) ?? '',
      status: run?.criteria[id]?.status ?? 'unknown',
    })),
    next: run?.progress?.next ?? null,
    updatedAt: run?.updatedAt ?? 0,
  };
}

/** Copy one exported goal in one transaction. */
async function copyExported(root: string, goal: ExportedGoal): Promise<GoalCopyResult> {
  const { slug, dir, rootKind } = goal;
  const files = readExported(goal);
  const text = (path: string): string | undefined => files.get(path)?.bytes.toString('utf8');
  const runText = text('run.json');
  const run = runText === undefined ? null : runFile.parse(JSON.parse(runText));
  // The run is judged by the contract it locked, not by a later edit of goal.yaml.
  const locked = run ? text(`evidence/${run.runId}/contract.yaml`) : undefined;
  const { contract } = parseContract(locked ?? text('goal.yaml') ?? '', {
    slug,
    projectRoot: root,
  });
  const id = `${slug}:${run?.runId ?? 'draft'}`;
  const goalKind: GoalKind = {
    kind: 'contract',
    slug,
    runId: run?.runId ?? null,
    tasks: contract ? tasksOf(contract) : [],
    dir,
    rootKind,
  };
  const copy = runCopy(run, contract);
  const status = goalStatusOf(copy.status);
  const listed = [...files.values()]
    .map((file) => file.listed)
    .sort((a, b) => (a.path < b.path ? -1 : 1));
  const notStored = listed
    .filter((file) => file.omitted)
    .map(({ path, bytes }) => ({ path, bytes }));

  const db = (await getDb(root)) as NodeSQLiteDatabase;
  const state = db.transaction(
    // @sync-invariant none:local-only a goal's rows stay on this device; parts of a file that shrank go with it
    (tx): GoalCopyResult['state'] => {
      const stored = tx
        .select({
          goalKind: jsonbText<GoalKind>(sql`${tasksGoal.goalKind}`),
          run: jsonbText<GoalRunCopy | null>(sql`${tasksGoal.run}`),
          files: jsonbText<GoalFileCopy[] | null>(sql`${tasksGoal.files}`),
          revision: tasksGoal.revision,
        })
        .from(tasksGoal)
        .where(eq(tasksGoal.idempotencyKey, id))
        .get();
      if (stored?.run && stored.run.engineRevision > copy.engineRevision) return 'older';
      const before = new Map((stored?.files ?? []).map((file) => [file.path, file]));
      const changed = listed.filter((file) => {
        const held = before.get(file.path);
        return held?.sha256 !== file.sha256 || held.symlink !== file.symlink;
      });
      // A file that is gone from the folder stays in the copy.
      const kept = (stored?.files ?? []).filter((file) => !files.has(file.path));
      const moved = stored?.goalKind.kind === 'contract' && stored.goalKind.dir !== dir;
      if (stored && changed.length === 0 && !moved) return 'unchanged';
      for (const file of changed) {
        const bytes = files.get(file.path)?.bytes ?? Buffer.alloc(0);
        const held = new Map(
          tx
            .select({ part: tasksGoalFile.part, sha256: tasksGoalFile.sha256 })
            .from(tasksGoalFile)
            .where(and(eq(tasksGoalFile.goalId, id), eq(tasksGoalFile.path, file.path)))
            .all()
            .map((row) => [row.part, row.sha256]),
        );
        for (let part = 0; part < file.parts; part++) {
          const body = bytes.subarray(part * PART_BYTES, (part + 1) * PART_BYTES);
          const hash = sha256(body);
          if (held.get(part) === hash) continue;
          tx.insert(tasksGoalFile)
            .values({
              id: `${id}/${file.path}#${part}`,
              goalId: id,
              path: file.path,
              part,
              body,
              sha256: hash,
            })
            .onConflictDoUpdate({ target: tasksGoalFile.id, set: { body, sha256: hash } })
            .run();
        }
        tx.delete(tasksGoalFile)
          .where(
            and(
              eq(tasksGoalFile.goalId, id),
              eq(tasksGoalFile.path, file.path),
              gte(tasksGoalFile.part, file.parts),
            ),
          )
          .run();
      }
      const now = new Date().toISOString();
      const values = {
        goalKind,
        title: contract?.title ?? null,
        intent: contract?.intent.verbatim ?? '',
        criteria: copy.criteria.map((c) => c.statement),
        status,
        turnBudget: contract?.budget.turns ?? 0,
        turnsUsed: copy.turn,
        pausedReason: status === 'paused' ? copy.status : null,
        run: copy,
        files: [...listed, ...kept],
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
      return 'stored';
    },
    { behavior: 'immediate' },
  );
  return { slug, id, state, notStored };
}

/** Take the project's copy lock; `null` while another process copies. */
async function lockCopy(root: string, retries: number): Promise<AbandonableLock | null> {
  try {
    return await acquireAbandonableLock(goalCopyLock(root), {
      stale: GOAL_COPY_LOCK_STALE_MS,
      update: 10_000,
      retries,
      // The transaction and the revision check protect the rows without the lock.
      onCompromised: () => {},
    });
  } catch {
    return null;
  }
}

/** How {@link copyGoals} chooses and waits. */
export interface CopyGoalsOptions {
  /** Copy this goal even when its files look unchanged. */
  readonly slug?: string;
  /** Wait for a copy that already runs, instead of leaving the work to it. */
  readonly wait?: boolean;
}

/**
 * Copy every goal that changed since the last copy into the store. One goal that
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
  const changedFolders = async (copied: ReadonlyMap<string, string>) =>
    (await goalFolders(root)).filter(({ slug, dir, stamp }) =>
      options.slug === undefined ? copied.get(dir) !== stamp : slug === options.slug,
    );
  if ((await changedFolders(copiedStamps(root))).length === 0) return [];
  const lock = await lockCopy(root, options.wait ? 10 : 0);
  if (!lock) return null;
  try {
    const copied = new Map(copiedStamps(root));
    const results: GoalCopyResult[] = [];
    const folders = await changedFolders(copied);
    for (const slug of new Set(folders.map((folder) => folder.slug))) {
      try {
        const exported = readSettled(root, slug);
        for (const goal of exported) results.push(await copyExported(root, goal));
        for (const { dir, stamp } of folders.filter((folder) => folder.slug === slug))
          if (exported.some((goal) => goal.dir === dir)) copied.set(dir, stamp);
        // After the commit, and per goal: a copy that dies keeps what it finished.
        saveCopiedStamps(root, copied);
      } catch (error) {
        const problem = error instanceof Error ? error.message : String(error);
        results.push({ slug, id: null, state: 'failed', notStored: [], problem });
        getLogger('goal').warn({ slug, problem }, 'goal not copied into the store');
      }
      // An export blocks this thread: let the lock refresh before the next one.
      await new Promise((resolve) => setImmediate(resolve));
    }
    return results;
  } finally {
    await lock.release().catch(() => lock.abandon());
  }
}

/**
 * Whether the store already holds this state of a run or a later one.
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
  const db = (await getDb(projectRoot)) as NodeSQLiteDatabase;
  const row = db
    .select({ run: jsonbText<GoalRunCopy | null>(sql`${tasksGoal.run}`) })
    .from(tasksGoal)
    .where(eq(tasksGoal.idempotencyKey, `${slug}:${runId}`))
    .get();
  return row?.run != null && row.run.engineRevision >= revision;
}

/** What {@link restoreGoal} gave back. */
export interface GoalRestoreResult {
  /** The goal's folder. */
  readonly dir: string;
  /** Files that were too large to copy, so they are not restored. */
  readonly notStored: readonly { readonly path: string; readonly bytes: number }[];
}

/**
 * Give a stored goal back to the runtime, which writes its files and refuses to
 * replace a newer run. Every stored file must match the hash the copy recorded,
 * or nothing is handed over.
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
        files: jsonbText<GoalFileCopy[] | null>(sql`${tasksGoal.files}`),
      })
      .from(tasksGoal)
      .where(eq(tasksGoal.idempotencyKey, id))
      .get();
    const parts = tx
      .select({ path: tasksGoalFile.path, body: tasksGoalFile.body })
      .from(tasksGoalFile)
      .where(eq(tasksGoalFile.goalId, id))
      .orderBy(asc(tasksGoalFile.path), asc(tasksGoalFile.part))
      .all();
    return { goal, parts };
  });
  if (read.goal?.goalKind.kind !== 'contract' || !read.goal.files) {
    // @sync-invariant none:input-shape no such stored goal; nothing is written
    return engineError('E_NOT_FOUND', `The store holds no copy of ${id}`, {
      exitCode: ExitCode.NOT_FOUND,
      fix: 'cleo goal status',
    });
  }
  const { slug, dir, rootKind } = read.goal.goalKind;
  const primary: Record<string, z.infer<typeof rawFile> | null> = Object.fromEntries(
    PRIMARY_FILES.map((name) => [name, null]),
  );
  const files: ExportedGoal['files'] = [];
  const notStored: { path: string; bytes: number }[] = [];
  for (const { path, bytes, sha256: hash, symlink, omitted } of read.goal.files) {
    if (omitted) {
      notStored.push({ path, bytes });
      continue;
    }
    if (symlink !== undefined) {
      files.push({ path, symlink });
      continue;
    }
    const body = Buffer.concat(read.parts.filter((p) => p.path === path).map((p) => p.body));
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
    const imported = importGoal(root, bundle);
    return imported.success ? engineSuccess({ dir: join(root, dir), notStored }) : imported;
  } finally {
    releaseScratch(scratch);
  }
}
