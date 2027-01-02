import type { DatabaseSync } from 'node:sqlite';

/**
 * Canonical edge-type constants for `brain_page_edges`.
 *
 * All code that writes or queries `brain_page_edges.edge_type` MUST use
 * these constants instead of raw string literals to prevent enum drift.
 *
 * The values here are a subset of `BRAIN_EDGE_TYPES` (memory-schema.ts).
 * They are duplicated as constants so callers do not need to import the
 * schema module (which carries Drizzle + SQLite dependencies).
 *
 * @epic T626
 */
export const EDGE_TYPES = {
  // Plasticity (Hebbian / STDP co-retrieval)
  CO_RETRIEVED: 'co_retrieved',
  // Temporal supersession
  SUPERSEDES: 'supersedes',
  // Task / decision / pattern → target context
  APPLIES_TO: 'applies_to',
  // Provenance
  DERIVED_FROM: 'derived_from',
  // Observation → symbol/file impact
  AFFECTS: 'affects',
  // Observation → symbol name mention
  MENTIONS: 'mentions',
  // Observation → symbol/file structural link
  DOCUMENTS: 'documents',
  // Memory node → nexus symbol/file (T645)
  CODE_REFERENCE: 'code_reference',
  // Conduit message → nexus symbol mention (T1071)
  CONDUIT_MENTIONS_SYMBOL: 'conduit_mentions_symbol',
  // Task → nexus symbol touched in files (T1067)
  TASK_TOUCHES_SYMBOL: 'task_touches_symbol',
} as const;

/** Discriminated union of the canonical edge type constant values. */
export type EdgeType = (typeof EDGE_TYPES)[keyof typeof EDGE_TYPES];

// ---------------------------------------------------------------------------
// Live-edge rule (T13062)
// ---------------------------------------------------------------------------

/**
 * SQL condition that keeps only live edges, optionally on a table alias.
 *
 * Dream Step 9c prunes an idle plastic edge by setting its weight to 0 and
 * keeps the row, so the prune stays reversible (D11255). A pruned edge is
 * history, not a relationship: every reader that presents edges as links
 * (traversal, neighbors, context, impact, graph views, bridges) filters with
 * this one rule. Readers that inspect or maintain the rows themselves
 * (plasticity internals, upsert lookups, doctor, backfill, counts, the
 * weight-change stream) read every row.
 *
 * @param alias - Table alias of `brain_page_edges` in the query, if any.
 * @returns A SQL boolean expression, e.g. `e.weight > 0`.
 * @example
 * ```ts
 * db.prepare(`SELECT from_id, to_id FROM brain_page_edges WHERE ${liveEdgeSql()}`);
 * db.prepare(`SELECT ... FROM brain_page_edges e WHERE e.from_id = ? AND ${liveEdgeSql('e')}`);
 * ```
 * @task T13062
 */
export function liveEdgeSql(alias?: string): string {
  return alias ? `${alias}.weight > 0` : 'weight > 0';
}

// ---------------------------------------------------------------------------
// Memory links and the number of a decision (T16478)
// ---------------------------------------------------------------------------

/**
 * SQL condition on a `brain_memory_links` row `l`: it means the entry that has its
 * `memory_id` here (T16478).
 *
 * It may not when two devices gave one decision number to two decisions. One of them
 * gets a new number, but its links keep the old one, and their rows do not tell which
 * decision they mean. The writer does in two cases: the device that made the decision
 * which has the number, and the device of the other one, once it gave that its new
 * number. A link of any other device to such a number does not count, right or wrong.
 * While the inbox still holds that another decision had, or gets, a number that one has
 * here, only the links of the device that made the one here count. None does while the
 * inbox holds that the one here gives the number up.
 *
 * @param db - The store, which may never have synced.
 * @returns A SQL boolean expression with no bind parameters; `1` when no number is in doubt.
 * @example
 * ```ts
 * db.prepare(`SELECT l.task_id FROM brain_memory_links l WHERE ${linkMeansEntrySql(db)}`);
 * ```
 */
export function linkMeansEntrySql(db: DatabaseSync): string {
  const tables = db
    .prepare(
      `SELECT name FROM main.sqlite_master
        WHERE name IN ('_sync_row_meta', '_sync_inbox', 'tasks_display_id_aliases')`,
    )
    .all();
  if (tables.length !== 3) return '1';
  // Numbers here that waiting transactions give to another decision, or take from it.
  // Read once, through the index on the stream and the status: the inbox can be long.
  const waiting = db
    .prepare(
      `WITH RECURSIVE streams(stream) AS (
         SELECT min(stream) FROM main._sync_inbox
         UNION ALL
         SELECT (SELECT min(i.stream) FROM main._sync_inbox AS i WHERE i.stream > streams.stream)
         FROM streams WHERE stream IS NOT NULL
       ), waiting AS (
       SELECT d.id, number.key AS at,
         d.uid IS coalesce(json_extract(op.value, '$.a.entity_uid'), json_extract(op.value, '$.u'))
           AND d.birth_fp IS coalesce(json_extract(op.value, '$.a.entity_birth_fp'), json_extract(op.value, '$.bfp')) AS own
       FROM streams
         JOIN main._sync_inbox AS i ON i.stream = streams.stream
           AND i.status IN ('staged', 'pending', 'held-skew', 'refused-schema')
         JOIN json_each(CASE WHEN instr(i.txn_json, '"brain_decisions"') AND json_valid(i.txn_json)
           THEN i.txn_json ELSE '{}' END, '$.ops') AS op
         JOIN json_each(json_array(json_extract(op.value, '$.a.id'), json_extract(op.value, '$.b.id'),
           json_extract(op.value, '$.a.display_id'))) AS number
         JOIN main.brain_decisions AS d ON d.id = number.value
       WHERE json_extract(op.value, '$.t') IN ('brain_decisions', 'tasks_display_id_aliases')
       )
       SELECT id, max(own) AS leaves FROM waiting WHERE NOT (own AND at = 0) GROUP BY id`,
    )
    .all();
  const list = (rows: typeof waiting) =>
    rows.map(({ id }) => `'${String(id).replaceAll("'", "''")}'`).join(', ');
  const given = `SELECT 1 FROM main.tasks_display_id_aliases AS given
    WHERE given.entity_table = 'brain_decisions' AND given.reason = 'collision-remint'`;
  if (waiting.length === 0 && !db.prepare(`${given} LIMIT 1`).get()) return '1';
  /** When and by which replica the row was born: the HLC of its `created_at`. */
  const born = (table: string, uid: string) =>
    `(SELECT coalesce(json_extract(m.fhlc, '$.created_at'), m.hlc) FROM main._sync_row_meta AS m
        WHERE m.tbl = '${table}' AND m.uid = ${uid})`;
  const link = born('brain_memory_links', 'l.uid');
  const holder = born(
    'brain_decisions',
    '(SELECT e.uid FROM main.brain_decisions AS e WHERE e.id = l.memory_id)',
  );
  return `NOT (l.memory_type = 'decision' AND ${link} IS NOT NULL
      AND (l.memory_id IN (${list(waiting.filter((n) => n.leaves))})
        OR (l.memory_id IN (${list(waiting)})
        OR EXISTS (${given} AND given.display_id = l.memory_id
          AND NOT coalesce(given.origin = substr(${link}, 22)
            AND ${link} > ${born('tasks_display_id_aliases', 'given.uid')}, 0)))
        AND substr(${link}, 22) IS NOT substr(${holder}, 22)))`;
}
