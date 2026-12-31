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
 * SQL for the edge type of a link type. They are the same, so each link has an
 * edge of its own, except `contradicts`: the reconciler retires the source of
 * such an edge, and a task cannot disprove a memory entry.
 *
 * @param linkType - SQL expression of the link type.
 * @returns A SQL expression.
 * @example
 * ```ts
 * db.prepare(`SELECT ${linkEdgeTypeSql('l.link_type')} FROM brain_memory_links l`);
 * ```
 */
export function linkEdgeTypeSql(linkType: string): string {
  return `CASE ${linkType} WHEN 'contradicts' THEN 'references' ELSE ${linkType} END`;
}

/**
 * SQL condition that leaves out a stored edge only a memory link stood for once
 * that link is gone (T16478). An older release removes the link alone, and sync
 * brings that here.
 *
 * @param alias - Table alias of `brain_page_edges` in the query, if any.
 * @returns A SQL boolean expression with no bind parameters.
 * @example
 * ```ts
 * db.prepare(`SELECT e.to_id FROM brain_page_edges e WHERE e.from_id = ? AND ${linkStandsSql('e')}`);
 * ```
 */
export function linkStandsSql(alias?: string): string {
  const edge = alias ? `${alias}.` : '';
  return `(${edge}provenance IS NOT '${MEMORY_LINK_EDGE_PROVENANCE}' OR EXISTS (
      SELECT 1 FROM main.brain_memory_links AS standing
      WHERE standing.memory_type = substr(${edge}from_id, 1, instr(${edge}from_id, ':') - 1)
        AND standing.memory_id = substr(${edge}from_id, instr(${edge}from_id, ':') + 1)
        AND standing.task_id = substr(${edge}to_id, 6)
        AND ${linkEdgeTypeSql('standing.link_type')} = ${edge}edge_type))`;
}

/**
 * SQL condition that keeps only live edges, optionally on a table alias.
 *
 * Dream Step 9c prunes an idle plastic edge by setting its weight to 0 and
 * keeps the row, so the prune stays reversible (D11255). A pruned edge is
 * history, not a relationship: every reader that presents edges as links
 * (traversal, neighbors, context, impact, graph views, bridges) filters with
 * this one rule, which also leaves out the edge of a memory link that is gone
 * ({@link linkStandsSql}). Readers that inspect or maintain the rows themselves
 * (plasticity internals, upsert lookups, doctor, backfill, counts, the
 * weight-change stream) read every row.
 *
 * @param alias - Table alias of `brain_page_edges` in the query, if any.
 * @returns A SQL boolean expression with no bind parameters.
 * @example
 * ```ts
 * db.prepare(`SELECT from_id, to_id FROM brain_page_edges WHERE ${liveEdgeSql()}`);
 * db.prepare(`SELECT ... FROM brain_page_edges e WHERE e.from_id = ? AND ${liveEdgeSql('e')}`);
 * ```
 * @task T13062
 */
export function liveEdgeSql(alias?: string): string {
  return `${alias ? `${alias}.` : ''}weight > 0 AND ${linkStandsSql(alias)}`;
}
