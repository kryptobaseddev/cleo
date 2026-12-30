/**
 * The store's rows of goals that were set in a harness itself (T16589).
 *
 * @module @cleocode/core/goal/harness-copy
 * @task T16589
 */

import { existsSync, readdirSync, statSync } from 'node:fs';
import type { GoalKind, GoalRunCopy } from '@cleocode/contracts';
import { sql } from 'drizzle-orm';
import type { NodeSQLiteDatabase } from 'drizzle-orm/node-sqlite';
import { claudeSessionFolder, sessionCheckouts } from '../paths.js';
import { tasksGoal } from '../store/schema/goal.js';
import { jsonbText } from '../store/schema/jsonb.js';
import { getDb } from '../store/sqlite.js';
import { codexReader, kimiReader, sessionActiveAt, storeMark, unreadGoals } from './copy-stamp.js';
import { goalsAfter, type HarnessGoal, markRead } from './harness-goal.js';
import { goalStatusOf } from './run-file.js';

/** Every harness goal the store holds. */
function storedGoals(db: Pick<NodeSQLiteDatabase, 'select'>): HarnessGoal[] {
  return db
    .select({
      id: tasksGoal.idempotencyKey,
      kind: jsonbText<GoalKind>(sql`${tasksGoal.goalKind}`),
      text: tasksGoal.intent,
      run: jsonbText<GoalRunCopy | null>(sql`${tasksGoal.run}`),
    })
    .from(tasksGoal)
    .all()
    .flatMap(({ id, kind, text, run }) =>
      kind.kind === 'harness' && run ? [{ id, sessionId: kind.harnessSessionId, text, run }] : [],
    );
}

/**
 * Every goal set in a harness, with what its session recorded since the last copy.
 *
 * @param root - Real path of the project root.
 * @returns The goals, whether the store holds each, when its session last wrote anything, and
 *   the checkout that session works in.
 */
export async function harnessGoals(
  root: string,
): Promise<
  (HarnessGoal & { readonly stored: boolean; readonly activeAt: number; readonly root: string })[]
> {
  const stored = storedGoals((await getDb(root)) as NodeSQLiteDatabase);
  const now = new Map(stored.map((goal) => [goal.id, goal]));
  // Claude Code keeps its sessions by the folder they work in.
  const homes = new Map<string, string>();
  for (const at of new Set([root, ...sessionCheckouts(root)])) {
    const folder = claudeSessionFolder(at);
    for (const name of existsSync(folder) ? readdirSync(folder) : [])
      if (name.endsWith('.jsonl')) homes.set(name.slice(0, -'.jsonl'.length), at);
    for (const { sessionId, records } of unreadGoals(at, storeMark(at))) {
      const before = stored.filter((goal) => goal.sessionId === sessionId);
      for (const goal of goalsAfter(sessionId, records, before)) now.set(goal.id, goal);
    }
  }
  const codex = await codexReader();
  if (codex) {
    const before = stored.filter(({ run }) => run.harness === 'codex');
    const unread = codex.unreadCodexGoals(root, storeMark(root));
    for (const goal of codex.codexGoalsAfter(unread, before)) now.set(goal.id, goal);
  }
  const kimi = await kimiReader(root);
  const files = new Map<string, string>();
  if (kimi)
    for (const { sessionId, path, records } of kimi.unreadKimiGoals(root, storeMark(root))
      .sessions) {
      files.set(sessionId, path);
      const before = stored.filter((goal) => goal.sessionId === sessionId);
      for (const goal of kimi.kimiGoalsAfter(sessionId, records, before)) now.set(goal.id, goal);
    }
  // Without its reader, a harness has no files here that could say more than the store.
  const readers: Readonly<Record<string, typeof sessionActiveAt | undefined>> = {
    claude: sessionActiveAt,
    codex: codex?.codexActiveAt,
    kimi: kimi?.kimiActiveAt,
  };
  const held = new Set(stored.map(({ id }) => id));
  return [...now.values()].map((goal) => {
    const at = homes.get(goal.sessionId) ?? root;
    const seen = readers[goal.run.harness ?? '']?.(at, goal.sessionId) ?? 0;
    // The file of a session that is not stored yet is only known from this read.
    const file = files.get(goal.sessionId);
    const written = file ? (statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0) : 0;
    return {
      ...goal,
      stored: held.has(goal.id),
      root: at,
      activeAt: Math.max(goal.run.updatedAt, written, seen),
    };
  });
}

/** Write the goals that differ from what the store holds. */
// @sync-invariant none:local-only a goal's rows stay on this device
function saveGoals(
  tx: Pick<NodeSQLiteDatabase, 'insert'>,
  goals: readonly HarnessGoal[],
  before: readonly HarnessGoal[],
): string[] {
  const changed: string[] = [];
  for (const goal of goals) {
    const held = before.find(({ id }) => id === goal.id);
    if (held && JSON.stringify(held.run) === JSON.stringify(goal.run)) continue;
    const goalKind: GoalKind = {
      kind: 'harness',
      harness: goal.run.harness ?? 'claude',
      harnessSessionId: goal.sessionId,
    };
    const now = new Date().toISOString();
    const values = {
      status: goalStatusOf(goal.run),
      turnsUsed: goal.run.turn,
      run: goal.run,
      updatedAt: now,
    };
    tx.insert(tasksGoal)
      .values({
        idempotencyKey: goal.id,
        goalKind,
        intent: goal.text,
        criteria: [],
        turnBudget: 0,
        files: [],
        revision: 1,
        createdAt: goal.run.startedAt ? new Date(goal.run.startedAt).toISOString() : now,
        ...values,
      })
      .onConflictDoUpdate({
        target: tasksGoal.idempotencyKey,
        set: { ...values, revision: sql`${tasksGoal.revision} + 1` },
      })
      .run();
    changed.push(goal.id);
  }
  return changed;
}

/**
 * Take every goal record the store has not seen into it. The caller holds the copy lock.
 *
 * @param root - Real path of the project root.
 * @returns The ids of the goals that are new or changed.
 */
export async function storeHarnessGoals(root: string): Promise<string[]> {
  const db = (await getDb(root)) as NodeSQLiteDatabase;
  const changed: string[] = [];
  for (const { path, sessionId, records, end } of unreadGoals(root, storeMark(root), true)) {
    db.transaction(
      // @sync-invariant none:local-only a goal's rows stay on this device
      (tx) => {
        const before = storedGoals(tx).filter((goal) => goal.sessionId === sessionId);
        changed.push(...saveGoals(tx, goalsAfter(sessionId, records, before), before));
      },
      { behavior: 'immediate' },
    );
    // After the commit: a copy that dies reads the same records again.
    markRead(root, path, end, storeMark(root));
  }
  const codex = await codexReader();
  const inCodex = codex?.unreadCodexGoals(root, storeMark(root));
  if (codex && inCodex && inCodex.rows.length + inCodex.cleared.length > 0) {
    const { storePasted } = await import('./pasted.js');
    db.transaction(
      // @sync-invariant none:local-only a goal's rows stay on this device
      (tx) => {
        const before = storedGoals(tx).filter(({ run }) => run.harness === 'codex');
        const saved = saveGoals(tx, codex.codexGoalsAfter(inCodex, before), before);
        changed.push(...new Set([...saved, ...storePasted(tx)]));
      },
      { behavior: 'immediate' },
    );
    inCodex.stored();
  }
  const kimi = await kimiReader(root);
  const inKimi = kimi?.unreadKimiGoals(root, storeMark(root), true).sessions ?? [];
  for (const { sessionId, path, records, end } of inKimi) {
    db.transaction(
      // @sync-invariant none:local-only a goal's rows stay on this device
      (tx) => {
        const before = storedGoals(tx).filter((goal) => goal.sessionId === sessionId);
        changed.push(
          ...saveGoals(tx, kimi?.kimiGoalsAfter(sessionId, records, before) ?? [], before),
        );
      },
      { behavior: 'immediate' },
    );
    kimi?.markKimiRead(root, path, end, storeMark(root));
  }
  return changed;
}
