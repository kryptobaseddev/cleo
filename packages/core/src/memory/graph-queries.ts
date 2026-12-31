/**
 * Brain graph traversal queries using recursive CTEs and native SQLite.
 *
 * Implements BFS traversal, typed neighbor lookup, 360-degree context view,
 * and aggregate statistics for the brain_page_nodes / brain_page_edges graph
 * populated by T528 + T530.
 *
 * Uses getBrainNativeDb() (DatabaseSync) for recursive CTEs that Drizzle's
 * ORM layer cannot express directly.
 *
 * @task T535
 * @epic T523
 */

import type { DatabaseSync } from 'node:sqlite';
import { getBrainDb, getBrainNativeDb } from '../store/memory-sqlite.js';
import type {
  BrainEdgeType,
  BrainPageEdgeRow,
  BrainPageNodeRow,
} from '../store/schema/memory-schema.js';
import { typedAll, typedGet } from '../store/typed-query.js';
import { liveEdgeSql } from './edge-types.js';
import { memoryEligibilityClause } from './eligibility.js';

// ---------------------------------------------------------------------------
// Return types
// ---------------------------------------------------------------------------

/** A node returned from a BFS traversal, annotated with its discovery depth. */
export interface TraceNode extends BrainPageNodeRow {
  /** Distance from the seed node (0 = seed itself). */
  depth: number;
}

/** A neighbor node with the edge that connects it to the queried node. */
export interface RelatedNode {
  /** The neighbour node. */
  node: BrainPageNodeRow;
  /** Edge relationship type. */
  edgeType: BrainEdgeType;
  /** Direction: 'out' (queried node is from_id) or 'in' (queried node is to_id). */
  direction: 'out' | 'in';
  /** Edge weight/confidence 0.0–1.0. */
  weight: number;
}

/** Full context for a single node: itself, incoming edges, outgoing edges, and neighbour nodes. */
export interface NodeContext {
  /** The node itself. */
  node: BrainPageNodeRow;
  /** Edges where this node is the target (in-edges). */
  inEdges: BrainPageEdgeRow[];
  /** Edges where this node is the source (out-edges). */
  outEdges: BrainPageEdgeRow[];
  /** All neighbour nodes reachable via in- or out-edges, deduplicated. */
  neighbors: RelatedNode[];
}

/** Aggregate statistics for the graph. */
export interface GraphStats {
  /** Node counts grouped by node_type. */
  nodesByType: Array<{ nodeType: string; count: number }>;
  /** Edge counts grouped by edge_type. */
  edgesByType: Array<{ edgeType: string; count: number }>;
  /** Total node count. */
  totalNodes: number;
  /** Total edge count. */
  totalEdges: number;
}

// ---------------------------------------------------------------------------
// Internal raw-row types (native db returns plain objects)
// ---------------------------------------------------------------------------

interface RawNode {
  id: string;
  node_type: string;
  label: string;
  quality_score: number;
  content_hash: string | null;
  last_activity_at: string;
  metadata_json: string | null;
  created_at: string;
  updated_at: string | null;
}

interface RawEdge {
  from_id: string;
  to_id: string;
  edge_type: string;
  weight: number;
  provenance: string | null;
  created_at: string;
  // T673-M3 plasticity columns — may be absent from partial SELECTs
  last_reinforced_at?: string | null;
  reinforcement_count?: number;
  plasticity_class?: string;
  last_depressed_at?: string | null;
  depression_count?: number;
  stability_score?: number | null;
}

/** Map a snake_case raw row to a camelCase BrainPageNodeRow. */
function mapNode(raw: RawNode): BrainPageNodeRow {
  return {
    id: raw.id,
    nodeType: raw.node_type as BrainPageNodeRow['nodeType'],
    label: raw.label,
    qualityScore: raw.quality_score,
    contentHash: raw.content_hash,
    lastActivityAt: raw.last_activity_at,
    metadataJson: raw.metadata_json,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
  };
}

/** Map a snake_case raw row to a camelCase BrainPageEdgeRow. */
function mapEdge(raw: RawEdge): BrainPageEdgeRow {
  return {
    fromId: raw.from_id,
    toId: raw.to_id,
    edgeType: raw.edge_type as BrainEdgeType,
    weight: raw.weight,
    provenance: raw.provenance,
    createdAt: raw.created_at,
    // T673-M3 plasticity columns (default to neutral values if absent from SELECT)
    lastReinforcedAt: raw.last_reinforced_at ?? null,
    reinforcementCount: raw.reinforcement_count ?? 0,
    plasticityClass: (raw.plasticity_class ?? 'static') as BrainPageEdgeRow['plasticityClass'],
    lastDepressedAt: raw.last_depressed_at ?? null,
    depressionCount: raw.depression_count ?? 0,
    stabilityScore: raw.stability_score ?? null,
  };
}

// ---------------------------------------------------------------------------
// Memory links — shown from their own rows (T16478)
// ---------------------------------------------------------------------------

/** What a memory link can join: node kind, table, and the SQL of its label and quality. */
const LINKED = [
  ['decision', 'decisions', 'e.decision', 'COALESCE(e.quality_score, 0.5)'],
  ['pattern', 'patterns', 'e.pattern', 'COALESCE(e.quality_score, 0.5)'],
  ['learning', 'learnings', 'e.insight', 'COALESCE(e.quality_score, 0.5)'],
  ['observation', 'observations', 'e.title', 'COALESCE(e.quality_score, 0.5)'],
  ['task', null, "e.id || ': ' || e.title", '0.7'],
] as const;

/**
 * SQL condition on a `brain_memory_links` row `l` that graph readers show (T16478).
 * `cleo memory link` stores that row only, so trace, related and context join it
 * themselves. This is the one rule for it: the task exists, the entry is current,
 * and the link means that entry.
 *
 * The last part is for a decision number that two devices gave out. One decision
 * got a new number, but its links kept the old one, and their rows do not tell which
 * decision they mean. The writer does in two cases: the device that made the decision
 * which has the number, and the device of the other one, once it gave that its new
 * number. A link of any other device to such a number is not shown, right or wrong.
 *
 * @param db - The store, which may never have synced.
 * @returns A SQL boolean expression with no bind parameters.
 */
function shownLinkSql(db: DatabaseSync): string {
  const kinds = LINKED.flatMap(([kind, table]) =>
    table
      ? `WHEN '${kind}' THEN EXISTS (SELECT 1 FROM main.brain_${table} AS e
          WHERE e.id = l.memory_id${memoryEligibilityClause(table, 'e')})`
      : [],
  );
  const shown = `EXISTS (SELECT 1 FROM main.tasks_tasks AS t WHERE t.id = l.task_id)
        AND CASE l.memory_type ${kinds.join(' ')} END`;
  const { n } = db
    .prepare(
      `SELECT count(*) AS n FROM main.sqlite_master
        WHERE name IN ('_sync_row_meta', '_sync_conflict', '_sync_inbox')`,
    )
    .get() ?? { n: 0 };
  if (n !== 3) return shown;
  /** When and by which replica the row was born: the HLC of its `created_at`. */
  const born = (table: string, uid: string) =>
    `(SELECT coalesce(json_extract(m.fhlc, '$.created_at'), m.hlc) FROM main._sync_row_meta AS m
          WHERE m.tbl = '${table}' AND m.uid = ${uid})`;
  const link = born('brain_memory_links', 'l.uid');
  const holder = born(
    'brain_decisions',
    '(SELECT e.uid FROM main.brain_decisions AS e WHERE e.id = l.memory_id)',
  );
  return `${shown}
        AND NOT (l.memory_type = 'decision' AND ${link} IS NOT NULL
          AND (EXISTS (SELECT 1 FROM main.tasks_display_id_aliases AS given
              WHERE given.entity_table = 'brain_decisions' AND given.display_id = l.memory_id
                AND given.reason = 'collision-remint'
                AND NOT coalesce(given.origin = substr(${link}, 22)
                  AND ${link} > ${born('tasks_display_id_aliases', 'given.uid')}, 0))
            OR l.memory_id IN (
              SELECT json_extract(i.txn_json, '$.ops[' || c.op_idx || '].a.id')
              FROM main._sync_conflict AS c JOIN main._sync_inbox AS i
                ON i.stream = c.stream AND i.seq = c.seq AND i.txn_idx = c.txn_idx
              WHERE c.resolved_at IS NULL AND c.tbl = 'brain_decisions'
                AND c.kind IN ('key-collision', 'uid-collision')))
          AND substr(${link}, 22) IS NOT substr(${holder}, 22))`;
}

/**
 * The links at one node as rows of edges, from the memory entry to the task,
 * without those a stored live edge of the same type already shows. `?1` is the node.
 */
function linkEdgesSql(shown: string, direction: 'in' | 'out'): string {
  const at =
    direction === 'in'
      ? "substr(?1, 1, 5) = 'task:' AND l.task_id = substr(?1, 6)"
      : "l.memory_type = substr(?1, 1, instr(?1, ':') - 1) AND l.memory_id = substr(?1, instr(?1, ':') + 1)";
  return `SELECT l.memory_type || ':' || l.memory_id AS from_id, 'task:' || l.task_id AS to_id,
             l.link_type AS edge_type, 1.0 AS weight, 'memory-link' AS provenance, l.created_at
      FROM main.brain_memory_links AS l
      WHERE ${at} AND ${shown}
        AND NOT EXISTS (SELECT 1 FROM brain_page_edges AS stored
          WHERE stored.from_id = l.memory_type || ':' || l.memory_id
            AND stored.to_id = 'task:' || l.task_id AND stored.edge_type = l.link_type
            AND ${liveEdgeSql('stored')})`;
}

/**
 * Select every node the CTE `found` names: the stored ones, and with `shown`
 * those that have no stored node but a link, from the entry or the task itself.
 */
function foundNodesSql(extra: string, shown?: string): string {
  const stored = `SELECT n.id, n.node_type, n.label, n.quality_score,
           n.content_hash, n.last_activity_at, n.metadata_json,
           n.created_at, n.updated_at${extra}
    FROM found f JOIN brain_page_nodes n ON n.id = f.id`;
  if (!shown) return stored;
  const linked = LINKED.map(([kind, table, label, quality]) => {
    const at = `(SELECT min(l.created_at) FROM main.brain_memory_links AS l
        WHERE ${table ? `l.memory_type = '${kind}' AND l.memory_id = e.id` : 'l.task_id = e.id'} AND ${shown})`;
    return `SELECT f.id, '${kind}', substr(${label}, 1, 200), ${quality}, NULL, ${at} AS at, NULL, ${at}, ${at}${extra}
    FROM found f JOIN main.${table ? `brain_${table}` : 'tasks_tasks'} AS e
      ON substr(f.id, 1, ${kind.length + 1}) = '${kind}:' AND e.id = substr(f.id, ${kind.length + 2})
    WHERE at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM brain_page_nodes n WHERE n.id = f.id)`;
  });
  return [stored, ...linked].join(' UNION ALL ');
}

/** Reads one node at a time, stored or known from a link. */
function nodeReader(db: DatabaseSync, shown: string): (nodeId: string) => RawNode | undefined {
  const read = db.prepare(`WITH found(id) AS (SELECT ?1) ${foundNodesSql('', shown)}`);
  return (nodeId) => typedGet<RawNode>(read, nodeId);
}

// ---------------------------------------------------------------------------
// traceBrainGraph — BFS traversal via recursive CTE
// ---------------------------------------------------------------------------

/**
 * Traverse the brain knowledge graph using BFS from a seed node.
 *
 * Uses a recursive CTE that follows edges in both directions. Nodes are
 * returned in ascending depth order, then descending quality_score. The seed
 * node itself is returned at depth 0.
 *
 * @param projectRoot - Absolute path to the project root (locates brain.db)
 * @param nodeId      - Starting node ID (format: '<type>:<source-id>')
 * @param maxDepth    - Maximum traversal depth (default 3)
 * @param snapshot    - Read this open store instead of the project's
 * @param followLinks - Also follow memory links (T16478); false for the global
 *   store, which holds no tasks
 * @returns Array of nodes annotated with their discovery depth
 *
 * @example
 * ```typescript
 * const nodes = await traceBrainGraph('/project', 'decision:D-abc123', 2);
 * for (const n of nodes) console.log(n.depth, n.id, n.label);
 * ```
 */
export async function traceBrainGraph(
  projectRoot: string,
  nodeId: string,
  maxDepth = 3,
  snapshot?: DatabaseSync,
  followLinks = true,
): Promise<TraceNode[]> {
  if (!snapshot) await getBrainDb(projectRoot);
  const nativeDb = snapshot ?? getBrainNativeDb(projectRoot);

  if (!nativeDb) return [];

  const shown = followLinks ? shownLinkSql(nativeDb) : undefined;
  // One step per table and direction, each an equality that an index answers.
  const hops = [
    ['e.to_id', `brain_page_edges e ON e.from_id = c.id AND ${liveEdgeSql('e')}`],
    ['e.from_id', `brain_page_edges e ON e.to_id = c.id AND ${liveEdgeSql('e')}`],
  ];
  if (shown) {
    // Not beside an edge that already leads there, which would double every path.
    const only = `${shown} AND NOT EXISTS (SELECT 1 FROM brain_page_edges stored
          WHERE stored.from_id = l.memory_type || ':' || l.memory_id
            AND stored.to_id = 'task:' || l.task_id AND ${liveEdgeSql('stored')})`;
    hops.push(
      [
        "'task:' || l.task_id",
        `main.brain_memory_links l ON l.memory_type = substr(c.id, 1, instr(c.id, ':') - 1)
          AND l.memory_id = substr(c.id, instr(c.id, ':') + 1) AND ${only}`,
      ],
      [
        "l.memory_type || ':' || l.memory_id",
        `main.brain_memory_links l ON substr(c.id, 1, 5) = 'task:'
          AND l.task_id = substr(c.id, 6) AND ${only}`,
      ],
    );
  }
  const steps = hops.map(
    ([next, hop]) => `UNION ALL
      SELECT ${next}, c.depth + 1, c.path || '|' || ${next}
      FROM connected c CROSS JOIN ${hop}
      WHERE c.depth < ?2 AND ('|' || c.path || '|') NOT LIKE ('%|' || ${next} || '|%')`,
  );

  // Recursive CTE — bidirectional BFS with cycle detection via path string.
  // The path is '|'-delimited node IDs. We check membership with a LIKE guard.
  const rows = typedAll<RawNode & { depth: number }>(
    nativeDb.prepare(
      `
    WITH RECURSIVE connected(id, depth, path) AS (
      SELECT ?1, 0, ?1
      ${steps.join('\n      ')}
    ),
    found AS MATERIALIZED (SELECT id, MIN(depth) AS depth FROM connected GROUP BY id)
    ${foundNodesSql(', f.depth', shown)}
    ORDER BY depth ASC, quality_score DESC
    `,
    ),
    nodeId,
    maxDepth,
  );

  // An unknown seed has no graph, even when an edge still names it.
  if (!rows.some((r) => r.id === nodeId)) return [];
  return rows.map((r) => ({ ...mapNode(r), depth: r.depth }));
}

// ---------------------------------------------------------------------------
// relatedBrainNodes — 1-hop neighbours with edge metadata
// ---------------------------------------------------------------------------

/**
 * Return the immediate (1-hop) neighbours of a node, including edge metadata.
 *
 * Follows edges in both directions. Results are sorted by edge weight
 * descending, then quality_score descending.
 *
 * @param projectRoot - Absolute path to the project root
 * @param nodeId      - Node to inspect (format: '<type>:<source-id>')
 * @param edgeType    - Optional edge type filter (e.g. 'applies_to')
 * @returns Array of neighbour nodes with edge relationship info
 *
 * @example
 * ```typescript
 * const related = await relatedBrainNodes('/project', 'decision:D-abc123', 'applies_to');
 * ```
 */
export async function relatedBrainNodes(
  projectRoot: string,
  nodeId: string,
  edgeType?: string,
): Promise<RelatedNode[]> {
  await getBrainDb(projectRoot);
  const nativeDb = getBrainNativeDb(projectRoot);

  if (!nativeDb) return [];

  const shown = shownLinkSql(nativeDb);
  const edgeFilter = edgeType ? 'WHERE e.edge_type = ?2' : '';
  // Outgoing (this node is from_id) and incoming (this node is to_id), from the
  // stored edges and from the memory links.
  const hops = (
    [
      ['out', 'to_id', 'from_id'],
      ['in', 'from_id', 'to_id'],
    ] as const
  ).flatMap(([direction, next, at]) =>
    [
      `SELECT * FROM brain_page_edges s WHERE s.${at} = ?1 AND ${liveEdgeSql('s')}`,
      linkEdgesSql(shown, direction),
    ].map(
      (edges) => `SELECT e.${next} AS id, e.edge_type, e.weight, '${direction}' AS direction
     FROM (${edges}) e ${edgeFilter}`,
    ),
  );
  const rows = typedAll<RawNode & { edge_type: string; weight: number; direction: string }>(
    nativeDb.prepare(
      `
    WITH found AS MATERIALIZED (${hops.join(' UNION ALL ')})
    ${foundNodesSql(', f.edge_type, f.weight, f.direction', shown)}
    ORDER BY weight DESC, quality_score DESC
    `,
    ),
    ...(edgeType ? [nodeId, edgeType] : [nodeId]),
  );

  return rows.map((r) => ({
    node: mapNode(r),
    edgeType: r.edge_type as BrainEdgeType,
    direction: r.direction as 'out' | 'in',
    weight: r.weight,
  }));
}

// ---------------------------------------------------------------------------
// contextBrainNode — 360-degree view of a single node
// ---------------------------------------------------------------------------

/**
 * Return a 360-degree view of a single graph node.
 *
 * Provides the node itself, all incoming edges, all outgoing edges, and the
 * full set of neighbour nodes with their edge relationships.
 *
 * @param projectRoot - Absolute path to the project root
 * @param nodeId      - Node to inspect (format: '<type>:<source-id>')
 * @returns Full context record, or null if the node does not exist
 *
 * @example
 * ```typescript
 * const ctx = await contextBrainNode('/project', 'decision:D-abc123');
 * if (ctx) {
 *   console.log(ctx.node.label, ctx.outEdges.length, 'outgoing edges');
 * }
 * ```
 */
export async function contextBrainNode(
  projectRoot: string,
  nodeId: string,
): Promise<NodeContext | null> {
  await getBrainDb(projectRoot);
  const nativeDb = getBrainNativeDb(projectRoot);

  if (!nativeDb) return null;

  const shown = shownLinkSql(nativeDb);
  const readNode = nodeReader(nativeDb, shown);
  const rawNode = readNode(nodeId);

  if (!rawNode) return null;

  const node = mapNode(rawNode);

  const edgesAt = (column: 'from_id' | 'to_id', direction: 'in' | 'out') =>
    typedAll<RawEdge>(
      nativeDb.prepare(
        `SELECT * FROM (SELECT from_id, to_id, edge_type, weight, provenance, created_at
         FROM brain_page_edges WHERE ${column} = ?1 AND ${liveEdgeSql()} ORDER BY weight DESC)
         UNION ALL ${linkEdgesSql(shown, direction)}`,
      ),
      nodeId,
    ).sort((a, b) => b.weight - a.weight);
  const rawOutEdges = edgesAt('from_id', 'out');
  const rawInEdges = edgesAt('to_id', 'in');

  const outEdges = rawOutEdges.map(mapEdge);
  const inEdges = rawInEdges.map(mapEdge);

  // Collect unique neighbour IDs from both directions
  const seenIds = new Set<string>([nodeId]);
  const neighbors: RelatedNode[] = [];

  for (const e of rawOutEdges) {
    if (!seenIds.has(e.to_id)) {
      seenIds.add(e.to_id);
      const rawNeighbour = readNode(e.to_id);
      if (rawNeighbour) {
        neighbors.push({
          node: mapNode(rawNeighbour),
          edgeType: e.edge_type as BrainEdgeType,
          direction: 'out',
          weight: e.weight,
        });
      }
    }
  }

  for (const e of rawInEdges) {
    if (!seenIds.has(e.from_id)) {
      seenIds.add(e.from_id);
      const rawNeighbour = readNode(e.from_id);
      if (rawNeighbour) {
        neighbors.push({
          node: mapNode(rawNeighbour),
          edgeType: e.edge_type as BrainEdgeType,
          direction: 'in',
          weight: e.weight,
        });
      }
    }
  }

  // Sort neighbours by weight descending
  neighbors.sort((a, b) => b.weight - a.weight);

  return { node, inEdges, outEdges, neighbors };
}

// ---------------------------------------------------------------------------
// graphStats — aggregate counts by type
// ---------------------------------------------------------------------------

/**
 * Return aggregate counts for brain_page_nodes and brain_page_edges by type.
 *
 * @param projectRoot - Absolute path to the project root
 * @returns Counts by node type and edge type, plus totals
 *
 * @example
 * ```typescript
 * const stats = await graphStats('/project');
 * console.log(stats.totalNodes, stats.totalEdges);
 * ```
 */
export async function graphStats(projectRoot: string): Promise<GraphStats> {
  await getBrainDb(projectRoot);
  const nativeDb = getBrainNativeDb(projectRoot);

  if (!nativeDb) {
    return { nodesByType: [], edgesByType: [], totalNodes: 0, totalEdges: 0 };
  }

  const nodeRows = typedAll<{ node_type: string; count: number }>(
    nativeDb.prepare(
      `SELECT node_type, COUNT(*) AS count
       FROM brain_page_nodes GROUP BY node_type ORDER BY count DESC`,
    ),
  );

  const edgeRows = typedAll<{ edge_type: string; count: number }>(
    nativeDb.prepare(
      `SELECT edge_type, COUNT(*) AS count
       FROM brain_page_edges GROUP BY edge_type ORDER BY count DESC`,
    ),
  );

  const totalNodes = nodeRows.reduce((s, r) => s + r.count, 0);
  const totalEdges = edgeRows.reduce((s, r) => s + r.count, 0);

  return {
    nodesByType: nodeRows.map((r) => ({ nodeType: r.node_type, count: r.count })),
    edgesByType: edgeRows.map((r) => ({ edgeType: r.edge_type, count: r.count })),
    totalNodes,
    totalEdges,
  };
}
