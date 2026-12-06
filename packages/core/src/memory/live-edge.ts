/**
 * The live-edge rule for `brain_page_edges` (T13062).
 *
 * Dream Step 9c prunes an idle plastic edge by setting its weight to 0 and
 * keeps the row, so the prune stays reversible (D11255). A pruned edge is
 * history, not a relationship: every reader that presents edges as links
 * (traversal, neighbors, context, impact, graph views, bridges) filters with
 * this one rule. Readers that inspect or maintain the rows themselves
 * (plasticity internals, upsert lookups, doctor, backfill, counts, the
 * weight-change stream) read every row.
 *
 * @task T13062
 */

/**
 * SQL condition that keeps only live edges, optionally on a table alias.
 *
 * @param alias - Table alias of `brain_page_edges` in the query, if any.
 * @returns A SQL boolean expression, e.g. `e.weight > 0`.
 * @example
 * ```ts
 * db.prepare(`SELECT from_id, to_id FROM brain_page_edges WHERE ${liveEdgeSql()}`);
 * db.prepare(`SELECT ... FROM brain_page_edges e WHERE e.from_id = ? AND ${liveEdgeSql('e')}`);
 * ```
 */
export function liveEdgeSql(alias?: string): string {
  return alias ? `${alias}.weight > 0` : 'weight > 0';
}
