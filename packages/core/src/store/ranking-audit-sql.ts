/**
 * Ranking audit for writers that bypass the accessor (T12706): bulk store
 * operations that write `cleo.db` with raw SQL on a `DatabaseSync` handle
 * (split-brain import, exodus reconcile). They read each task's ranking
 * inputs before and after, and write `ranking_changed` rows in the same shape
 * `rankingAuditEntry` gives the accessor path, so `cleo history ranking`
 * shows them like any other change.
 *
 * @task T12706
 */

import type { DatabaseSync } from 'node:sqlite';
import type { Task } from '@cleocode/contracts';
import type { RankingAuditEntry, RankingSnapshot } from '../tasks/ranking-audit.js';

/**
 * Every task's ranking inputs, read straight from a store.
 *
 * @param db - An open store connection.
 * @param schema - The attached schema to read (default `main`).
 * @returns Snapshot per task id (depends sorted); empty when the store has
 *   no task tables yet.
 * @task T12706
 */
export function readRankingSnapshots(
  db: DatabaseSync,
  schema = 'main',
): Map<string, RankingSnapshot> {
  const out = new Map<string, RankingSnapshot>();
  const present = (table: string): boolean =>
    db
      .prepare(`SELECT 1 FROM ${schema}.sqlite_master WHERE type = 'table' AND name = ?`)
      .get(table) !== undefined;
  if (!present('tasks_tasks') || !present('tasks_task_dependencies')) return out;
  // Read only the ranking columns this store has (an old or minimal schema
  // may lack some); a missing column reads as null.
  const cols = new Set(
    (db.prepare(`PRAGMA ${schema}.table_info(tasks_tasks)`).all() as Array<{ name: string }>).map(
      (c) => c.name,
    ),
  );
  const pick = (col: string): string => (cols.has(col) ? col : `NULL AS ${col}`);
  const tasks = db
    .prepare(
      `SELECT id, ${pick('priority')}, ${pick('severity')}, ${pick('role')} FROM ${schema}.tasks_tasks`,
    )
    .all() as Array<{
    id: string;
    priority: string | null;
    severity: string | null;
    role: string | null;
  }>;
  for (const t of tasks) {
    out.set(t.id, {
      priority: (t.priority as Task['priority'] | null) ?? null,
      severity: (t.severity as NonNullable<Task['severity']> | null) ?? null,
      kind: (t.role as NonNullable<Task['kind']> | null) ?? null,
      depends: [],
    });
  }
  const deps = db
    .prepare(`SELECT task_id, depends_on FROM ${schema}.tasks_task_dependencies`)
    .all() as Array<{ task_id: string; depends_on: string }>;
  for (const d of deps) out.get(d.task_id)?.depends.push(d.depends_on);
  for (const snap of out.values()) snap.depends.sort();
  return out;
}

/**
 * A ranking audit entry as a `tasks_audit_log` row (column names).
 *
 * @param entry - The entry from `rankingAuditEntry`.
 * @returns Column → value.
 * @task T12706
 */
export function rankingAuditColumns(entry: RankingAuditEntry): Record<string, string | null> {
  return {
    id: entry.id,
    timestamp: entry.timestamp,
    action: entry.action,
    task_id: entry.taskId,
    actor: entry.actor,
    session_id: entry.sessionId,
    details_json: JSON.stringify(entry.details),
    before_json: JSON.stringify(entry.before),
    after_json: JSON.stringify(entry.after),
  };
}
