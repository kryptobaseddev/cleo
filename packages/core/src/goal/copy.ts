/**
 * The store's full copy of every goal (T16589).
 *
 * The goal runtime works on files: `<store>/<slug>/{goal.yaml,run.json,ledger.jsonl,evidence/}`.
 * {@link copyGoals} puts them into `tasks_goal` and `tasks_goal_file`, so that a
 * deleted folder loses nothing and a backup of `cleo.db` carries the goal.
 * {@link restoreGoal} writes missing files back. The files stay the working copy:
 * CLEO never changes one that exists.
 *
 * @module @cleocode/core/goal/copy
 * @task T16589
 */

import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type {
  GoalContract,
  GoalFileCopy,
  GoalKind,
  GoalRunCopy,
  GoalStatus,
} from '@cleocode/contracts';
import { and, asc, eq, gte, sql } from 'drizzle-orm';
import type { NodeSQLiteDatabase } from 'drizzle-orm/node-sqlite';
import { z } from 'zod';
import { isWithin } from '../nexus/stored-roots.js';
import { getProjectRoot } from '../paths.js';
import { tasksGoal, tasksGoalFile } from '../store/schema/goal.js';
import { jsonbText } from '../store/schema/jsonb.js';
import { getDb } from '../store/sqlite.js';
import { parseContract } from './contract/parse.js';
import { GOAL_ID } from './draft.js';
import { archiveDirectories, draftDirectories } from './draft-paths.js';

/** Bytes per stored part: a growing ledger rewrites at most this much per change. */
const PART_BYTES = 64 * 1024;

/** shortcut: one file is read whole; a larger one is reported as not stored. Raise it when evidence needs it. */
const MAX_FILE_BYTES = 32 * 1024 * 1024;

/** Caches of this checkout that the runtime itself never archives, and its unfinished writes. */
const NOT_STATE = /^probe(\.\w+)?\.json(\..*)?$|\.tmp$/;

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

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

/** What one goal folder's copy did. */
export interface GoalCopyResult {
  /** The goal. */
  readonly slug: string;
  /** The stored row, or `null` when the folder could not be read. */
  readonly id: string | null;
  /** `older`: the store holds a later state of this run, so the folder was not copied. */
  readonly state: 'stored' | 'unchanged' | 'older' | 'failed';
  /** Files that are not in the copy, and why. */
  readonly notStored: readonly { readonly path: string; readonly reason: string }[];
  /** Why the copy failed. */
  readonly problem?: string;
}

/** What {@link restoreGoal} did, by path inside the goal folder. */
export interface GoalRestoreResult {
  /** The folder, absolute. */
  readonly dir: string;
  /** Files written back. */
  readonly restored: readonly string[];
  /** Files on disk that differ from the copy; left as they are. */
  readonly differs: readonly string[];
}

/** CLEO's own state for a runtime state. A spent budget is not live: it needs a person. */
function goalStatusOf(run: string): GoalStatus {
  if (run === 'complete') return 'satisfied';
  if (run === 'failed' || run === 'aborted' || run === 'superseded') return 'abandoned';
  return run === 'running' || run === 'waiting' || run === 'verifying' ? 'active' : 'paused';
}

/** Every file of a folder by its path inside it. Links are not followed. */
function readFolder(dir: string): {
  files: Map<string, Buffer>;
  notStored: { path: string; reason: string }[];
} {
  const files = new Map<string, Buffer>();
  const notStored: { path: string; reason: string }[] = [];
  const walk = (rel: string): void => {
    for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path);
      else if (NOT_STATE.test(entry.name)) continue;
      else if (!entry.isFile()) notStored.push({ path, reason: 'not a regular file' });
      else if (statSync(join(dir, path)).size > MAX_FILE_BYTES)
        notStored.push({ path, reason: `larger than ${MAX_FILE_BYTES} bytes` });
      else files.set(path, readFileSync(join(dir, path)));
    }
  };
  walk('');
  return { files, notStored };
}

/** One moment of a folder: read again when the runtime wrote the run meanwhile. */
function readSettledFolder(dir: string): ReturnType<typeof readFolder> {
  for (let attempt = 0; ; attempt++) {
    const read = readFolder(dir);
    const run = read.files.get('run.json');
    const now = existsSync(join(dir, 'run.json')) ? readFileSync(join(dir, 'run.json')) : undefined;
    if (run === undefined ? now === undefined : now?.equals(run)) return read;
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

/** Copy one goal folder in one transaction. */
async function copyFolder(root: string, dir: string, slug: string): Promise<GoalCopyResult> {
  const { files, notStored } = readSettledFolder(dir);
  const runBytes = files.get('run.json');
  const run = runBytes ? runFile.parse(JSON.parse(runBytes.toString('utf8'))) : null;
  // The run is judged by the contract it locked, not by a later edit of goal.yaml.
  const locked = run && files.get(`evidence/${run.runId}/contract.yaml`);
  const text = (locked || files.get('goal.yaml'))?.toString('utf8') ?? '';
  const { contract } = parseContract(text, { slug, projectRoot: root });
  const id = `${slug}:${run?.runId ?? 'draft'}`;
  const goalKind: GoalKind = {
    kind: 'contract',
    slug,
    runId: run?.runId ?? null,
    tasks: contract ? tasksOf(contract) : [],
  };
  const copy = runCopy(run, contract);
  const status = goalStatusOf(copy.status);
  const listed: GoalFileCopy[] = [...files]
    .map(([path, bytes]) => ({
      path,
      bytes: bytes.length,
      sha256: sha256(bytes),
      parts: Math.ceil(bytes.length / PART_BYTES),
    }))
    .sort((a, b) => (a.path < b.path ? -1 : 1));

  const db = (await getDb(root)) as NodeSQLiteDatabase;
  const state = db.transaction(
    (tx): GoalCopyResult['state'] => {
      const stored = tx
        .select({
          run: jsonbText<GoalRunCopy | null>(sql`${tasksGoal.run}`),
          files: jsonbText<GoalFileCopy[] | null>(sql`${tasksGoal.files}`),
          revision: tasksGoal.revision,
        })
        .from(tasksGoal)
        .where(eq(tasksGoal.idempotencyKey, id))
        .get();
      if (stored?.run && stored.run.engineRevision > copy.engineRevision) return 'older';
      const before = new Map((stored?.files ?? []).map((file) => [file.path, file]));
      const changed = listed.filter((file) => before.get(file.path)?.sha256 !== file.sha256);
      // A file that is gone from the folder stays in the copy.
      const kept = (stored?.files ?? []).filter((file) => !files.has(file.path));
      if (stored && changed.length === 0) return 'unchanged';
      for (const file of changed) {
        const bytes = files.get(file.path) ?? Buffer.alloc(0);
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

/**
 * Copy every goal of a project into the store. A goal that did not change writes
 * nothing, and one that cannot be read never stops the others.
 *
 * @param projectRoot - Project root (default: resolved).
 * @returns One result per goal folder, live stores before archives.
 */
export async function copyGoals(projectRoot?: string): Promise<GoalCopyResult[]> {
  const root = realpathSync(projectRoot ?? getProjectRoot());
  const results: GoalCopyResult[] = [];
  const stores = [...(await draftDirectories(root)), ...(await archiveDirectories(root))];
  for (const store of new Set(stores)) {
    if (!existsSync(store) || !isWithin(root, realpathSync(store))) continue;
    for (const entry of readdirSync(store, { withFileTypes: true })) {
      const dir = join(store, entry.name);
      if (!entry.isDirectory() || !GOAL_ID.test(entry.name)) continue;
      if (!existsSync(join(dir, 'goal.yaml')) && !existsSync(join(dir, 'run.json'))) continue;
      try {
        results.push(await copyFolder(root, dir, entry.name));
      } catch (error) {
        const problem = error instanceof Error ? error.message : String(error);
        results.push({ slug: entry.name, id: null, state: 'failed', notStored: [], problem });
      }
    }
  }
  return results;
}

/**
 * Write a stored goal's missing files back into its folder. Every file must hash
 * to what the copy recorded, or nothing is written.
 *
 * @param id - The stored goal's id.
 * @param projectRoot - Project root (default: resolved).
 * @returns What was written and what differs, or `null` when no such copy exists.
 */
export async function restoreGoal(
  id: string,
  projectRoot?: string,
): Promise<GoalRestoreResult | null> {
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
  if (read.goal?.goalKind.kind !== 'contract' || !read.goal.files) return null;
  const { slug } = read.goal.goalKind;
  const [current, legacy] = await draftDirectories(root);
  const stores = [current, legacy, ...(await archiveDirectories(root))];
  if (!GOAL_ID.test(slug)) {
    // @sync-invariant none:input-shape the name comes from a row another device may have written
    throw new Error(`The stored copy of ${id} names no goal folder; nothing was written`);
  }
  const store = stores.find((dir) => existsSync(join(dir, slug))) ?? current;
  const dir = join(store, slug);

  const missing: { path: string; bytes: Buffer }[] = [];
  const differs: string[] = [];
  for (const file of read.goal.files) {
    const bytes = Buffer.concat(read.parts.filter((p) => p.path === file.path).map((p) => p.body));
    // The path comes from a row another device may have written.
    const inside = isWithin(dir, join(dir, file.path)) && !file.path.split('/').includes('..');
    if (!inside || sha256(bytes) !== file.sha256) {
      // @sync-invariant none:input-shape a damaged copy is never written over a goal folder
      throw new Error(`The stored copy of ${id} is damaged at ${file.path}; nothing was written`);
    }
    const target = join(dir, file.path);
    if (!lstatSync(target, { throwIfNoEntry: false })) missing.push({ path: file.path, bytes });
    else if (!lstatSync(target).isFile() || sha256(readFileSync(target)) !== file.sha256)
      differs.push(file.path);
  }
  // The run last: the runtime must never see a run without its ledger and evidence.
  missing.sort((a, b) => Number(a.path === 'run.json') - Number(b.path === 'run.json'));
  for (const { path, bytes } of missing) {
    const target = join(dir, path);
    mkdirSync(dirname(target), { recursive: true });
    if (!isWithin(root, realpathSync(dirname(target)))) {
      // @sync-invariant none:input-shape a linked folder must not lead a restore out of the project
      throw new Error(`${path} would be written outside this project`);
    }
    const partial = `${target}.${process.pid}.tmp`;
    try {
      writeFileSync(partial, bytes, { flag: 'wx' });
      renameSync(partial, target);
    } finally {
      rmSync(partial, { force: true });
    }
  }
  return { dir, restored: missing.map((file) => file.path), differs };
}
