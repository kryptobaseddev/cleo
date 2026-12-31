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
import { edgelessLinksSql, linkStandsSql } from '../store/memory-accessor.js';
import { getBrainDb, getBrainNativeDb } from '../store/memory-sqlite.js';
import type {
  BrainEdgeType,
  BrainPageEdgeRow,
  BrainPageNodeRow,
} from '../store/schema/memory-schema.js';
import { typedAll, typedGet } from '../store/typed-query.js';
import { liveEdgeSql } from './edge-types.js';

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

/**
 * Select every node the CTE `found` names: the stored ones, and those only a
 * memory link without an edge needs ({@link edgelessLinksSql}).
 */
function foundNodesSql(extra: string): string {
  return ['brain_page_nodes', 'link_nodes']
    .map(
      (nodes) => `SELECT n.id, n.node_type, n.label, n.quality_score,
           n.content_hash, n.last_activity_at, n.metadata_json,
           n.created_at, n.updated_at, ${extra}
    FROM found f JOIN ${nodes} n ON n.id = f.id`,
    )
    .join(' UNION ALL ');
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
 * @param followLinks - Also follow memory links that have no edge; false for the
 *   global store, which holds no tasks (T16478)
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

  // One step per table and direction, each an equality that an index of the
  // stored table answers. `link_edges` has no index, so its steps go over the
  // links themselves and look the pair up in it.
  const shown = `${liveEdgeSql('e')}${followLinks ? ` AND ${linkStandsSql('e')}` : ''}`;
  const steps = [
    ['e.to_id', `brain_page_edges e ON e.from_id = c.id AND ${shown}`],
    ['e.from_id', `brain_page_edges e ON e.to_id = c.id AND ${shown}`],
    [
      "'task:' || l.task_id",
      `main.brain_memory_links l ON l.memory_type = substr(c.id, 1, instr(c.id, ':') - 1)
        AND l.memory_id = substr(c.id, instr(c.id, ':') + 1)
        AND (c.id, 'task:' || l.task_id) IN (SELECT from_id, to_id FROM link_edges)`,
    ],
    [
      "l.memory_type || ':' || l.memory_id",
      `main.brain_memory_links l ON c.id LIKE 'task:%' AND l.task_id = substr(c.id, 6)
        AND (l.memory_type || ':' || l.memory_id, c.id) IN (SELECT from_id, to_id FROM link_edges)`,
    ],
  ].map(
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
    WITH RECURSIVE ${edgelessLinksSql(followLinks)},
    connected(id, depth, path) AS (
      SELECT ?1, 0, ?1
      ${steps.join('\n      ')}
    ),
    found AS MATERIALIZED (SELECT id, MIN(depth) AS depth FROM connected GROUP BY id)
    ${foundNodesSql('f.depth')}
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

  const edgeFilter = edgeType ? 'AND e.edge_type = ?2' : '';

  // Outgoing (this node is from_id) and incoming (this node is to_id), from the
  // stored edges and from the memory links that have none.
  const hops = [`brain_page_edges e WHERE ${linkStandsSql('e')} AND`, 'link_edges e WHERE'].flatMap(
    (from) => [
      `SELECT e.to_id AS id, e.edge_type, e.weight, 'out' AS direction
     FROM ${from} e.from_id = ?1 AND ${liveEdgeSql('e')} ${edgeFilter}`,
      `SELECT e.from_id AS id, e.edge_type, e.weight, 'in' AS direction
     FROM ${from} e.to_id = ?1 AND ${liveEdgeSql('e')} ${edgeFilter}`,
    ],
  );
  const rows = typedAll<RawNode & { edge_type: string; weight: number; direction: string }>(
    nativeDb.prepare(
      `
    WITH ${edgelessLinksSql()},
    found AS MATERIALIZED (${hops.join(' UNION ALL ')})
    ${foundNodesSql('f.edge_type, f.weight, f.direction')}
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

  const rawNode = typedGet<RawNode>(
    nativeDb.prepare(
      `SELECT id, node_type, label, quality_score, content_hash,
              last_activity_at, metadata_json, created_at, updated_at
       FROM brain_page_nodes WHERE id = ?`,
    ),
    nodeId,
  );

  if (!rawNode) return null;

  const node = mapNode(rawNode);

  const rawOutEdges = typedAll<RawEdge>(
    nativeDb.prepare(
      `SELECT from_id, to_id, edge_type, weight, provenance, created_at
       FROM brain_page_edges e WHERE from_id = ? AND ${liveEdgeSql()} AND ${linkStandsSql('e')}
       ORDER BY weight DESC`,
    ),
    nodeId,
  );

  const rawInEdges = typedAll<RawEdge>(
    nativeDb.prepare(
      `SELECT from_id, to_id, edge_type, weight, provenance, created_at
       FROM brain_page_edges e WHERE to_id = ? AND ${liveEdgeSql()} AND ${linkStandsSql('e')}
       ORDER BY weight DESC`,
    ),
    nodeId,
  );

  const outEdges = rawOutEdges.map(mapEdge);
  const inEdges = rawInEdges.map(mapEdge);

  // Collect unique neighbour IDs from both directions
  const seenIds = new Set<string>([nodeId]);
  const neighbors: RelatedNode[] = [];

  for (const e of rawOutEdges) {
    if (!seenIds.has(e.to_id)) {
      seenIds.add(e.to_id);
      const rawNeighbour = typedGet<RawNode>(
        nativeDb.prepare(
          `SELECT id, node_type, label, quality_score, content_hash,
                  last_activity_at, metadata_json, created_at, updated_at
           FROM brain_page_nodes WHERE id = ?`,
        ),
        e.to_id,
      );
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
      const rawNeighbour = typedGet<RawNode>(
        nativeDb.prepare(
          `SELECT id, node_type, label, quality_score, content_hash,
                  last_activity_at, metadata_json, created_at, updated_at
           FROM brain_page_nodes WHERE id = ?`,
        ),
        e.from_id,
      );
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
