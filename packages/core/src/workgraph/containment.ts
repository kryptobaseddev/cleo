/**
 * Batched WorkGraph containment queries backed by the canonical tasks.parent_id
 * hierarchy.
 *
 * This service intentionally reads only the `tasks` table. Saga membership and
 * other non-containment links remain relation-backed and are not consulted here.
 *
 * @task T10577
 * @saga T10538
 */

import { createHash } from 'node:crypto';
import type {
  VerificationGate,
  WorkGraphAuditOptions,
  WorkGraphAuditResult,
  WorkGraphContainmentAncestorsResult,
  WorkGraphContainmentChildrenResult,
  WorkGraphContainmentNode,
  WorkGraphContainmentQueryService,
  WorkGraphEdge,
  WorkGraphNode,
  WorkGraphPageInfo,
  WorkGraphProjectionMismatch,
  WorkGraphReadyFrontierBlockedBy,
  WorkGraphReadyFrontierOptions,
  WorkGraphReadyFrontierResult,
  WorkGraphReadyFrontierTask,
  WorkGraphRollupCounts,
  WorkGraphSubtreePercentages,
  WorkGraphSubtreeSummaryOptions,
  WorkGraphSubtreeSummaryResult,
  WorkGraphTraversalOptions,
  WorkGraphTraversalResult,
  WorkGraphTreeNode,
  WorkGraphTreeOptions,
  WorkGraphTreeResult,
} from '@cleocode/contracts';
import {
  validateWorkGraphHierarchy,
  type WorkGraphDependencyBlocker,
} from '@cleocode/contracts/workgraph.js';
import { isReadinessDependencySatisfied } from '../tasks/dependency-check.js';
import { SqliteWorkGraphRelationQueryService } from './relations.js';

type TaskRow = {
  id: string;
  title: string;
  type: WorkGraphNode['type'];
  status: WorkGraphNode['status'];
  priority: WorkGraphNode['priority'];
  parent_id: string | null;
};

type AncestorTaskRow = TaskRow & {
  root_id: string;
  depth: number;
};

type ChildTaskRow = TaskRow & {
  root_id: string;
};

type DescendantTaskRow = TaskRow & {
  root_id: string;
  depth: number;
  sort_cursor: string;
};

type ReadyFrontierRow = TaskRow & {
  root_id: string;
  role: string | null;
  verification_json: string | null;
  depends_on: string | null;
  dep_status: WorkGraphNode['status'] | null;
};

type WorkGraphTaskStatus = WorkGraphNode['status'];
type WorkGraphTaskType = WorkGraphNode['type'];

const PERCENT_DENOMINATOR_DESCRIPTION =
  'percentages use subtree.total as the denominator, include archived descendants, and exclude the root node';
const TASK_STATUS_ORDER: readonly WorkGraphTaskStatus[] = [
  'pending',
  'active',
  'blocked',
  'done',
  'cancelled',
  'archived',
  'proposed',
];
const TASK_TYPE_ORDER: readonly WorkGraphTaskType[] = ['saga', 'epic', 'task', 'subtask'];
const VERIFICATION_GATE_ORDER: readonly VerificationGate[] = [
  'implemented',
  'testsPassed',
  'qaPassed',
  'cleanupDone',
  'securityPassed',
  'documented',
  'nexusImpact',
];

export interface SqliteWorkGraphContainmentReader {
  prepare(sql: string): {
    all(...params: readonly unknown[]): unknown[];
    iterate?(...params: readonly unknown[]): Iterable<unknown>;
  };
}

const TASK_COLUMNS = 't.id, t.title, t.type, t.status, t.priority, t.parent_id';

function uniqueIds(ids: readonly string[]): string[] {
  return [...new Set(ids.filter((id) => id.length > 0))];
}

function emptyResults<T>(rootIds: readonly string[], key: 'ancestors' | 'children'): T[] {
  return uniqueIds(rootIds).map((rootId) => ({ rootId, [key]: [] }) as T);
}

function valuesCte(ids: readonly string[]): string {
  return ids.map(() => '(?)').join(', ');
}

function toNode(row: TaskRow): WorkGraphContainmentNode {
  return {
    id: row.id,
    title: row.title,
    type: row.type,
    status: row.status,
    priority: row.priority,
    parentId: row.parent_id ?? undefined,
  };
}

function toTreeNode(row: DescendantTaskRow): WorkGraphTreeNode {
  return { ...toNode(row), depth: row.depth };
}

function parseGateBlockers(verificationJson: string | null): { gate: VerificationGate }[] {
  if (verificationJson === null || verificationJson.trim() === '') return [];
  try {
    const parsed = JSON.parse(verificationJson) as {
      gates?: Partial<Record<VerificationGate, boolean | null>>;
    };
    const gates = parsed.gates ?? {};
    return VERIFICATION_GATE_ORDER.filter((gate) => gate in gates && gates[gate] !== true).map(
      (gate) => ({ gate }),
    );
  } catch {
    return [];
  }
}

function rollupBlockedBy(
  tasks: readonly WorkGraphReadyFrontierTask[],
): WorkGraphReadyFrontierBlockedBy[] {
  const dependencies = new Map<string, string[]>();
  const gates = new Map<VerificationGate, string[]>();

  for (const task of tasks) {
    for (const blocker of task.dependencyBlockers) {
      const blocks = dependencies.get(blocker.taskId) ?? [];
      blocks.push(task.id);
      dependencies.set(blocker.taskId, blocks);
    }
    for (const blocker of task.gateBlockers) {
      const blocks = gates.get(blocker.gate) ?? [];
      blocks.push(task.id);
      gates.set(blocker.gate, blocks);
    }
  }

  return [
    ...[...dependencies.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([blockerId, blocks]) => ({ kind: 'dependency' as const, blockerId, blocks })),
    ...[...gates.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([gate, blocks]) => ({ kind: 'gate' as const, gate, blocks })),
  ];
}

/** A different scope or changed evidence would splice two incompatible readings together. */
export class FrontierCursorStaleError extends Error {}

function groupReadyFrontierRows(
  { rootId, role, cursor, limit }: WorkGraphReadyFrontierOptions,
  rows: Iterable<ReadyFrontierRow>,
): WorkGraphReadyFrontierResult {
  const size = normalizeLimit(limit ?? 20);
  const offset = cursor === undefined ? 0 : Number(cursor.split('.', 1)[0]);
  const digest = createHash('sha256').update(JSON.stringify([rootId, role]));
  const ready: WorkGraphReadyFrontierTask[] = [];
  const blocked: WorkGraphReadyFrontierTask[] = [];
  const page: WorkGraphReadyFrontierTask[] = [];
  let total = 0;
  let readyCount = 0;
  let current: ReadyFrontierRow | undefined;
  let dependencies: WorkGraphDependencyBlocker[] = [];

  // SQL keeps all edges of a task together. Count the whole snapshot, retaining only this page.
  function finishTask() {
    if (!current) return;
    const runnable =
      (current.status === 'pending' || current.status === 'active') && dependencies.length === 0;
    if (runnable) readyCount++;
    if (total >= offset && total < offset + size) {
      const task = {
        ...toNode(current),
        role: current.role ?? undefined,
        dependencyBlockers: dependencies,
        gateBlockers: parseGateBlockers(current.verification_json),
      };
      page.push(task);
      (runnable ? ready : blocked).push(task);
    }
    total++;
  }

  for (const row of rows) {
    digest.update(JSON.stringify(row));
    if (row.id !== current?.id) {
      finishTask();
      current = row;
      dependencies = [];
    }
    if (
      row.depends_on !== null &&
      !isReadinessDependencySatisfied(row.dep_status ?? undefined) &&
      dependencies.at(-1)?.taskId !== row.depends_on
    ) {
      dependencies.push({ taskId: row.depends_on, status: row.dep_status ?? 'unknown' });
    }
  }
  finishTask();

  const at = (index: number) =>
    index + '.' + digest.copy().update(String(index)).digest('base64url');
  if (
    cursor !== undefined &&
    (!Number.isSafeInteger(offset) || offset <= 0 || offset >= total || cursor !== at(offset))
  ) {
    // @sync-invariant none:local-only no mutation or partial page on a changed read
    throw new FrontierCursorStaleError('Frontier cursor is invalid or the scoped graph changed.');
  }
  const hasMore = offset + size < total;
  return {
    rootId,
    role,
    pageInfo: {
      total,
      ready: readyCount,
      blocked: total - readyCount,
      hasMore,
      ...(hasMore && { nextCursor: at(offset + size) }),
    },
    groups: { ready, blocked, blockedBy: rollupBlockedBy(page) },
  };
}

function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined) return 100;
  if (!Number.isFinite(limit) || limit <= 0) return 100;
  return Math.min(Math.floor(limit), 500);
}

function normalizeMaxDepth(maxDepth: number | undefined): number | null {
  if (maxDepth === undefined) return null;
  if (!Number.isFinite(maxDepth)) return null;
  return Math.max(0, Math.floor(maxDepth));
}

function pageInfo(rows: readonly DescendantTaskRow[], limit: number): WorkGraphPageInfo {
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const nextCursor = pageRows.at(-1)?.sort_cursor;
  return hasMore && nextCursor !== undefined ? { hasMore, nextCursor } : { hasMore };
}

function incrementBucket<T extends string>(bucket: Partial<Record<T, number>>, key: T): void {
  bucket[key] = (bucket[key] ?? 0) + 1;
}

function rollupRows(rows: readonly DescendantTaskRow[]): WorkGraphRollupCounts {
  const byStatus: Partial<Record<WorkGraphTaskStatus, number>> = {};
  const byType: Partial<Record<WorkGraphTaskType, number>> = {};
  for (const row of rows) {
    incrementBucket(byStatus, row.status);
    incrementBucket(byType, row.type);
  }
  return { total: rows.length, byStatus, byType };
}

function percentage(count: number, denominator: number): number {
  if (denominator === 0) return 0;
  return Math.round((count / denominator) * 10000) / 100;
}

function subtreePercentages(rollup: WorkGraphRollupCounts): WorkGraphSubtreePercentages {
  return {
    active: percentage(rollup.byStatus.active ?? 0, rollup.total),
    blocked: percentage(rollup.byStatus.blocked ?? 0, rollup.total),
    cancelled: percentage(rollup.byStatus.cancelled ?? 0, rollup.total),
    done: percentage(rollup.byStatus.done ?? 0, rollup.total),
    pending: percentage(rollup.byStatus.pending ?? 0, rollup.total),
  };
}

function compareProjectedRollup(
  actual: WorkGraphRollupCounts,
  expected: WorkGraphRollupCounts | undefined,
): WorkGraphProjectionMismatch[] {
  if (expected === undefined) return [];
  const mismatches: WorkGraphProjectionMismatch[] = [];
  if (actual.total !== expected.total) {
    mismatches.push({ field: 'total', expected: expected.total, actual: actual.total });
  }
  for (const status of TASK_STATUS_ORDER) {
    const actualCount = actual.byStatus[status] ?? 0;
    const expectedCount = expected.byStatus[status] ?? 0;
    if (actualCount !== expectedCount) {
      mismatches.push({ field: `status:${status}`, expected: expectedCount, actual: actualCount });
    }
  }
  for (const type of TASK_TYPE_ORDER) {
    const actualCount = actual.byType[type] ?? 0;
    const expectedCount = expected.byType[type] ?? 0;
    if (actualCount !== expectedCount) {
      mismatches.push({ field: `type:${type}`, expected: expectedCount, actual: actualCount });
    }
  }
  return mismatches;
}

function containmentEdge(parentId: string, childId: string): WorkGraphEdge {
  return { fromId: parentId, toId: childId, kind: 'contains' };
}

function resultBuckets(rootIds: readonly string[]): Map<string, WorkGraphContainmentNode[]> {
  return new Map(uniqueIds(rootIds).map((rootId) => [rootId, []]));
}

/** SQLite implementation of batched containment lookups for WorkGraph callers. */
export class SqliteWorkGraphContainmentQueryService implements WorkGraphContainmentQueryService {
  readonly #db: SqliteWorkGraphContainmentReader;

  constructor(db: SqliteWorkGraphContainmentReader) {
    this.#db = db;
  }

  /**
   * Load ancestor chains for many roots using a single recursive CTE over
   * `tasks.parent_id`.
   *
   * Results are ordered root-first within each ancestor chain.
   */
  getAncestors(rootIds: readonly string[]): readonly WorkGraphContainmentAncestorsResult[] {
    const ids = uniqueIds(rootIds);
    if (ids.length === 0) return emptyResults(ids, 'ancestors');

    const sql = `WITH RECURSIVE input(root_id) AS (VALUES ${valuesCte(ids)}),
ancestor_edges(root_id, id, depth) AS (
  SELECT input.root_id, root.parent_id, 1
  FROM input
  JOIN tasks_tasks root ON root.id = input.root_id
  WHERE root.parent_id IS NOT NULL
  UNION ALL
  SELECT ancestor_edges.root_id, parent.parent_id, ancestor_edges.depth + 1
  FROM ancestor_edges
  JOIN tasks_tasks parent ON parent.id = ancestor_edges.id
  WHERE parent.parent_id IS NOT NULL
)
SELECT ancestor_edges.root_id, ancestor_edges.depth, ${TASK_COLUMNS}
FROM ancestor_edges
JOIN tasks_tasks t ON t.id = ancestor_edges.id
ORDER BY ancestor_edges.root_id ASC, ancestor_edges.depth DESC`;

    const rows = this.#db.prepare(sql).all(...ids) as AncestorTaskRow[];
    const buckets = resultBuckets(ids);
    for (const row of rows) buckets.get(row.root_id)?.push(toNode(row));

    return ids.map((rootId) => ({ rootId, ancestors: buckets.get(rootId) ?? [] }));
  }

  /**
   * Load direct children for many parents using one `parent_id IN (...)` query.
   * Descendants are intentionally not expanded here.
   */
  getChildren(parentIds: readonly string[]): readonly WorkGraphContainmentChildrenResult[] {
    const ids = uniqueIds(parentIds);
    if (ids.length === 0) return emptyResults(ids, 'children');

    const placeholders = ids.map(() => '?').join(', ');
    const sql = `SELECT t.parent_id AS root_id, ${TASK_COLUMNS}
FROM tasks_tasks t
WHERE t.parent_id IN (${placeholders})
ORDER BY t.parent_id ASC, t.position ASC, t.created_at ASC, t.id ASC`;

    const rows = this.#db.prepare(sql).all(...ids) as ChildTaskRow[];
    const buckets = resultBuckets(ids);
    for (const row of rows) buckets.get(row.root_id)?.push(toNode(row));

    return ids.map((rootId) => ({ rootId, children: buckets.get(rootId) ?? [] }));
  }

  /**
   * Read a paginated descendant tree using one recursive CTE.
   *
   * The final row order is breadth-first and stable, and `limit + 1` rows are
   * fetched so callers can page without issuing per-node child lookups.
   */
  tree(options: WorkGraphTreeOptions): WorkGraphTreeResult {
    const limit = normalizeLimit(options.limit);
    const maxDepth = normalizeMaxDepth(options.maxDepth);
    if (maxDepth === 0) {
      return { rootId: options.rootId, nodes: [], edges: [], pageInfo: { hasMore: false } };
    }

    const sql = `WITH RECURSIVE descendants(root_id, id, depth) AS (
  SELECT ? AS root_id, child.id, 1
  FROM tasks_tasks child
  WHERE child.parent_id = ? AND child.id <> child.parent_id
  UNION ALL
  SELECT descendants.root_id, child.id, descendants.depth + 1
  FROM descendants
  JOIN tasks_tasks parent ON parent.id = descendants.id
  JOIN tasks_tasks child ON child.parent_id = parent.id
  WHERE child.id <> descendants.root_id AND (? IS NULL OR descendants.depth < ?)
), ordered AS (
  SELECT descendants.root_id,
         descendants.depth,
         printf('%08d:%s', descendants.depth, t.id) AS sort_cursor,
         ${TASK_COLUMNS}
  FROM descendants
  JOIN tasks_tasks t ON t.id = descendants.id
)
SELECT *
FROM ordered
WHERE (? IS NULL OR sort_cursor > ?)
ORDER BY sort_cursor ASC
LIMIT ?`;

    const cursor = options.cursor ?? null;
    const rows = this.#db
      .prepare(sql)
      .all(
        options.rootId,
        options.rootId,
        maxDepth,
        maxDepth,
        cursor,
        cursor,
        limit + 1,
      ) as DescendantTaskRow[];
    const info = pageInfo(rows, limit);
    const pageRows = info.hasMore ? rows.slice(0, limit) : rows;
    const nodes = pageRows.map(toTreeNode);
    const edges = pageRows.map((row) => containmentEdge(row.parent_id ?? options.rootId, row.id));

    return { rootId: options.rootId, nodes, edges, pageInfo: info };
  }

  /**
   * Summarize direct and full-subtree descendant counts for one root.
   *
   * Percentages are intentionally tied to the full subtree denominator and the
   * optional direct projection comparison lets callers detect stale cached child
   * rollups without trusting any derived storage column.
   */
  summarizeSubtree(options: WorkGraphSubtreeSummaryOptions): WorkGraphSubtreeSummaryResult {
    return this.#summary(options, this.#descendants(options.rootId));
  }

  #descendants(rootId: string) {
    const sql = `WITH RECURSIVE summary_descendants(root_id, id, depth) AS (
  SELECT ? AS root_id, child.id, 1
  FROM tasks_tasks child
  WHERE child.parent_id = ? AND child.id <> child.parent_id
  UNION ALL
  SELECT summary_descendants.root_id, child.id, summary_descendants.depth + 1
  FROM summary_descendants
  JOIN tasks_tasks parent ON parent.id = summary_descendants.id
  JOIN tasks_tasks child ON child.parent_id = parent.id
  WHERE child.id <> summary_descendants.root_id
)
SELECT summary_descendants.root_id,
       summary_descendants.depth,
       printf('%08d:%s', summary_descendants.depth, t.id) AS sort_cursor,
       ${TASK_COLUMNS}
FROM summary_descendants
JOIN tasks_tasks t ON t.id = summary_descendants.id
ORDER BY sort_cursor ASC`;

    return this.#db.prepare(sql).all(rootId, rootId) as DescendantTaskRow[];
  }

  #summary(
    options: WorkGraphSubtreeSummaryOptions,
    rows: DescendantTaskRow[],
  ): WorkGraphSubtreeSummaryResult {
    const direct = rollupRows(rows.filter((row) => row.depth === 1));
    const subtree = rollupRows(rows);
    const projectionMismatches = compareProjectedRollup(direct, options.expectedDirectRollup);

    return {
      rootId: options.rootId,
      direct,
      subtree,
      percentDenominator: {
        basis: 'subtree-total',
        total: subtree.total,
        description: PERCENT_DENOMINATOR_DESCRIPTION,
      },
      percentages: subtreePercentages(subtree),
      staleProjection: projectionMismatches.length > 0,
      projectionMismatches,
    };
  }

  /**
   * Group runnable frontier descendants by dependency readiness while preserving
   * gate metadata for verification diagnostics. A missing prerequisite
   * blocks the affected task and leaves independent work visible.
   */
  readyFrontier(options: WorkGraphReadyFrontierOptions): WorkGraphReadyFrontierResult {
    const roleFilter = options.role === undefined ? '' : 'AND t.role = ?';
    const sql = `WITH RECURSIVE ready_frontier_scope(root_id, id) AS (
  SELECT ? AS root_id, child.id
  FROM tasks_tasks child
  WHERE child.parent_id = ? AND child.id <> child.parent_id
  UNION ALL
  SELECT ready_frontier_scope.root_id, child.id
  FROM ready_frontier_scope
  JOIN tasks_tasks parent ON parent.id = ready_frontier_scope.id
  JOIN tasks_tasks child ON child.parent_id = parent.id
  WHERE child.id <> ready_frontier_scope.root_id
)
SELECT ready_frontier_scope.root_id,
       t.id,
       t.title,
       t.type,
       t.status,
       t.priority,
       t.parent_id,
       t.role,
       t.verification_json,
       td.depends_on,
       dep.status AS dep_status
FROM ready_frontier_scope
JOIN tasks_tasks t ON t.id = ready_frontier_scope.id
LEFT JOIN tasks_task_dependencies td ON td.task_id = t.id
LEFT JOIN tasks_tasks dep ON dep.id = td.depends_on
WHERE t.status IN ('pending', 'active', 'blocked', 'proposed')
${roleFilter}
ORDER BY t.priority ASC, t.created_at ASC, t.id ASC, td.depends_on ASC`;

    const params =
      options.role === undefined
        ? [options.rootId, options.rootId]
        : [options.rootId, options.rootId, options.role];
    const stmt = this.#db.prepare(sql);
    const rows = stmt.iterate?.(...params) ?? stmt.all(...params);
    return groupReadyFrontierRows(options, rows as Iterable<ReadyFrontierRow>);
  }

  /** Keep full-scope diagnostics independent of the traversal page. Frontier pages use tasks.frontier. */
  audit(options: WorkGraphAuditOptions): WorkGraphAuditResult {
    const { rootId, limit, maxDepth, cursor } = options;
    const size = normalizeLimit(limit);
    const descendants = this.#descendants(rootId);
    const boundary = this.#db
      .prepare(`SELECT ${TASK_COLUMNS} FROM tasks_tasks t
      WHERE t.id = ? OR t.id = (SELECT parent_id FROM tasks_tasks WHERE id = ?)`)
      .all(rootId, rootId) as TaskRow[];
    // Supply the root's parent for type lookup without reporting on that out-of-scope row.
    const scoped = new Set([rootId, ...descendants.map((row) => row.id)]);
    const violations = validateWorkGraphHierarchy(
      [...boundary, ...descendants].map(toNode),
    ).violations.filter((v) => scoped.has(v.taskId));
    return {
      rootId,
      hierarchy: {
        valid: violations.length === 0,
        violations: violations.slice(0, size),
        ...(violations.length > size && { truncated: true as const }),
      },
      traversal: this.traverse({ rootId, limit, maxDepth, cursor, direction: 'descendants' }),
      frontier: this.readyFrontier({ rootId, limit }),
      rollup: this.#summary({ rootId }, descendants),
      ...(options.includeRelations && {
        relationEdges: new SqliteWorkGraphRelationQueryService(this.#db).listRelationEdges({
          rootId,
          limit: size,
          includeDependencies: true,
        }),
      }),
    };
  }

  /** Follow containment or actual dependencies. Advisory links never extend the search. */
  traverse(options: WorkGraphTraversalOptions): WorkGraphTraversalResult {
    const { rootId, direction } = options;
    const page = direction === 'descendants' ? this.tree(options) : this.#walk(options);
    if (!options.includeRelations) return { ...page, direction };
    const { edges, truncated } = new SqliteWorkGraphRelationQueryService(
      this.#db,
    ).listRelationEdges({
      rootId,
      limit: normalizeLimit(options.limit),
    });
    const links = edges.map(({ fromId, toId, kind }) => ({ fromId, toId, kind }));
    return {
      ...page,
      direction,
      edges: [...page.edges, ...links],
      ...(truncated && { truncated }),
    };
  }

  #walk({ rootId, direction, limit, maxDepth, cursor }: WorkGraphTraversalOptions) {
    const size = normalizeLimit(limit);
    const ancestors = direction === 'ancestors';
    const downstream = direction === 'downstream';
    const links = ancestors
      ? 'SELECT id AS child, parent_id AS parent FROM tasks_tasks'
      : 'SELECT task_id AS child, depends_on AS parent FROM tasks_task_dependencies';
    const step = this.#db.prepare(`WITH links AS (${links})
      SELECT ${TASK_COLUMNS}, links.child, links.parent FROM links
      JOIN tasks_tasks t ON t.id = links.${downstream ? 'child' : 'parent'}
      WHERE links.${downstream ? 'parent' : 'child'} IN (SELECT value FROM json_each(?))
      ORDER BY t.id, links.child, links.parent`);
    const seen = new Set([rootId]);
    const nodes: WorkGraphNode[] = [];
    const edges: WorkGraphEdge[] = [];
    const shared: WorkGraphEdge[] = [];
    let wave = [rootId];
    let nextCursor: string | undefined;
    const page = (hasMore: boolean) => ({
      rootId,
      nodes,
      edges: [...edges, ...shared.slice(0, size - edges.length)],
      ...(edges.length + shared.length > size && { truncated: true as const }),
      pageInfo: hasMore ? { hasMore, nextCursor } : { hasMore },
    });
    for (let depth = 1; wave.length && depth <= (maxDepth ?? Infinity); depth++) {
      const ids = JSON.stringify(wave);
      const rows = step.iterate?.(ids) ?? step.all(ids);
      wave = [];
      for (const row of rows as Iterable<TaskRow & { child: string; parent: string }>) {
        const edge = ancestors
          ? containmentEdge(row.parent, row.child)
          : { fromId: row.child, toId: row.parent, kind: 'depends_on' as const };
        // Reserve one edge per returned task before filling spare space with shared prerequisites.
        if (seen.has(row.id)) {
          if (nodes.at(-1)?.id === row.id && wave.at(-1) === row.id && shared.length < size)
            shared.push(edge);
          continue;
        }
        seen.add(row.id);
        wave.push(row.id);
        const key = String(depth).padStart(8, '0') + ':' + row.id;
        if (cursor && key <= cursor) continue;
        if (nodes.length === size) return page(true);
        nextCursor = key;
        nodes.push(toNode(row));
        edges.push(edge);
      }
    }
    return page(false);
  }
}

/** Create a WorkGraph containment query service over an already-open SQLite DB. */
export function createSqliteWorkGraphContainmentQueryService(
  db: SqliteWorkGraphContainmentReader,
): WorkGraphContainmentQueryService {
  return new SqliteWorkGraphContainmentQueryService(db);
}
