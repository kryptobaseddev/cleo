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

/**
 * Provenance of an edge that only a `brain_memory_links` row stands for
 * (T16478). Removing the link removes it; any other writer of the same edge
 * puts its own provenance in place, and the edge then outlives the link.
 */
export const MEMORY_LINK_EDGE_PROVENANCE = 'memory-link';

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
