/**
 * The words of a goal that Codex keeps in files beside it (T16689).
 *
 * Codex writes a long or pasted text into a file and leaves only a sentence with its path in
 * the goal. It removes such files later, and another machine never has them. So the store
 * keeps their text with the goal.
 *
 * @module @cleocode/core/goal/pasted
 * @task T16689
 */

import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import type { GoalFileCopy, GoalKind } from '@cleocode/contracts';
import { redactWrittenText } from '@cleocode/utils';
import { eq, sql } from 'drizzle-orm';
import type { NodeSQLiteDatabase } from 'drizzle-orm/node-sqlite';
import { tasksGoal } from '../store/schema/goal.js';
import { jsonbText } from '../store/schema/jsonb.js';
import { getDb } from '../store/sqlite.js';
import { pastedPaths } from './codex-goal.js';
import { PART_BYTES, writeParts } from './copy.js';
import { storedBody } from './current.js';

/** Most of one file that is kept. A larger one is named with its size. */
export const PASTED_LIMIT_BYTES = 1024 * 1024;

/** One file a goal points to. */
export interface PastedText {
  /** Its path as the goal has it. */
  readonly path: string;
  /** Its text without secrets; `null` when neither the store nor the disk has it. */
  readonly text: string | null;
  /** SHA-256 of that text. */
  readonly sha256?: string;
  /** Why the text is missing, or what a reader must know about it. */
  readonly note?: string;
}

const hashOf = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

/** Name of the stored copy of the n-th file, in the order the goal names them. */
const nameOf = (n: number): string => `pasted/${n + 1}.txt`;

/** The text of a file as it is stored, or why there is none. Secrets go as in `cleo save`. */
function readPasted(path: string): Buffer | string {
  try {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) return 'the file is gone';
    if (!info.isFile()) return 'it is no plain file';
    if (info.size > PASTED_LIMIT_BYTES)
      return `it has ${info.size} bytes, more than the ${PASTED_LIMIT_BYTES} CLEO keeps`;
    return Buffer.from(redactWrittenText(readFileSync(path, 'utf8')));
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * Keep the text of every file the stored Codex goals point to, once. What is stored stays,
 * whatever becomes of the file.
 *
 * @param tx - The transaction that stores the goals.
 * @returns The ids of the goals that got text.
 */
// @sync-invariant none:local-only a goal's rows stay on this device
export function storePasted(
  tx: Pick<NodeSQLiteDatabase, 'select' | 'insert' | 'update' | 'delete'>,
): string[] {
  const rows = tx
    .select({
      id: tasksGoal.idempotencyKey,
      kind: jsonbText<GoalKind>(sql`${tasksGoal.goalKind}`),
      text: tasksGoal.intent,
      files: jsonbText<GoalFileCopy[] | null>(sql`${tasksGoal.files}`),
    })
    .from(tasksGoal)
    .all();
  const changed: string[] = [];
  for (const { id, kind, text, files } of rows) {
    if (kind.kind !== 'harness' || kind.harness !== 'codex') continue;
    const held = files ?? [];
    const added = pastedPaths(text).flatMap((from, n): GoalFileCopy[] => {
      const path = nameOf(n);
      if (held.some((file) => file.path === path)) return [];
      const bytes = readPasted(from);
      if (typeof bytes === 'string') return [];
      const parts = Math.ceil(bytes.length / PART_BYTES);
      const listed = { path, bytes: bytes.length, sha256: hashOf(bytes), parts };
      writeParts(tx, id, { listed, bytes });
      return [listed];
    });
    if (added.length === 0) continue;
    tx.update(tasksGoal)
      .set({
        files: [...held, ...added],
        revision: sql`${tasksGoal.revision} + 1`,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(tasksGoal.idempotencyKey, id))
      .run();
    changed.push(id);
  }
  return changed;
}

/**
 * The files a goal points to, from the store, else from the disk.
 *
 * @param root - A checkout of the project.
 * @param id - The goal's row; it need not be stored yet.
 * @param text - The goal's own text.
 * @returns One entry per file, in the order the goal names them; empty without any.
 */
export async function pastedOf(root: string, id: string, text: string): Promise<PastedText[]> {
  const paths = pastedPaths(text);
  if (paths.length === 0) return [];
  const db = (await getDb(root)) as NodeSQLiteDatabase;
  const row = db
    .select({ files: jsonbText<GoalFileCopy[] | null>(sql`${tasksGoal.files}`) })
    .from(tasksGoal)
    .where(eq(tasksGoal.idempotencyKey, id))
    .get();
  return paths.map((path, n) => {
    const now = readPasted(path);
    const listed = row?.files?.find((file) => file.path === nameOf(n));
    const body = listed && storedBody(db, id, listed.path);
    if (body && hashOf(body) === listed.sha256) {
      const changed = typeof now !== 'string' && hashOf(now) !== listed.sha256;
      return {
        path,
        text: body.toString('utf8'),
        sha256: listed.sha256,
        ...(changed && { note: 'the file changed since; these are the words CLEO stored first' }),
      };
    }
    const damaged = listed ? 'the stored copy is damaged' : undefined;
    if (typeof now === 'string')
      return { path, text: null, note: [damaged, now].filter(Boolean).join(', and ') };
    const sha256 = hashOf(now);
    return { path, text: now.toString('utf8'), sha256, ...(damaged && { note: damaged }) };
  });
}

/**
 * The owner's full words: the text of the goal, then each file it points to.
 *
 * @param root - A checkout of the project.
 * @param id - The goal's row.
 * @param text - The goal's own text.
 * @returns The text alone when it points to no file. A file without text is named with the reason.
 */
export async function fullWords(root: string, id: string, text: string): Promise<string> {
  const files = await pastedOf(root, id, text);
  return [
    text,
    ...files.map(({ path, text: words, sha256, note }, n) => {
      const facts = [path, ...(sha256 ? [`sha256 ${sha256}`] : []), ...(note ? [note] : [])];
      const head = `--- file ${n + 1} of ${files.length} of this goal: ${facts.join('; ')} ---`;
      return words === null ? `${head}\nIts words are not in CLEO.` : `${head}\n${words}`;
    }),
  ].join('\n\n');
}
