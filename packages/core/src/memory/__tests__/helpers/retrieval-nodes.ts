/**
 * Gives every entry of a logged retrieval its graph node, as the real writers do: learning leaves
 * out an entry without one (T16895).
 *
 * @task T16895
 */

import type { DatabaseSync } from 'node:sqlite';

/** Install it on a test store, before the first retrieval is logged. */
export function nodesForRetrievals(db: DatabaseSync): void {
  db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS nodes_for_retrievals
    AFTER INSERT ON main.brain_retrieval_log WHEN json_valid(NEW.entry_ids)
    BEGIN
      INSERT OR IGNORE INTO brain_page_nodes
        (id, node_type, label, quality_score, created_at, last_activity_at)
      SELECT CASE
               WHEN value LIKE '%:%' THEN value
               WHEN value GLOB 'D[-0-9]*' THEN 'decision:' || value
               WHEN value GLOB 'L[-0-9]*' THEN 'learning:' || value
               WHEN value GLOB 'P[-0-9]*' THEN 'pattern:' || value
               ELSE 'observation:' || value
             END,
             'observation', value, 0.5, datetime('now'), datetime('now')
      FROM json_each(NEW.entry_ids);
    END`);
}
