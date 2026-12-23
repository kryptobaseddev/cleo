/**
 * NEXUS symbol impact (blast radius) analysis.
 *
 * Performs a BFS upstream traversal from a named symbol to identify all
 * direct and transitive callers. Returns a risk classification and
 * per-depth node lists. Used by `cleo nexus impact`.
 *
 * @task T1473
 */

import type {
  NexusImpactResult as ImpactOperationResult,
  KnowledgeCoverage,
  NexusImpactParams,
  RiskTier,
} from '@cleocode/contracts';
import { eq, placeholder } from 'drizzle-orm';
import { compactKnowledgeCoverage } from '../doctor/knowledge-summary.js';
import { type EngineResult, engineError, engineSuccess } from '../engine-result.js';
import { getNexusDb, getNexusNativeDb, nexusSchema } from '../store/nexus-sqlite.js';
import {
  assessKnowledgeCoverage,
  KnowledgeSymbolAmbiguityError,
  recordKnowledgeGap,
  resolveKnowledgeSymbol,
  scopeKnowledgeCoverage,
} from './knowledge.js';

/** Risk level classification for an impacted symbol. */
export type NexusRiskLevel = RiskTier;

/** A single impacted node at a given BFS depth. */
export interface NexusImpactNode {
  /** Node ID. */
  nodeId: string;
  /** Symbol name. */
  name: string;
  /** Node kind. */
  kind: string;
  /** Relative file path, or null. */
  filePath: string | null;
  /** Reason strings (populated when opts.why is true). */
  reasons: string[];
}

/** One BFS depth layer. */
export interface NexusImpactLayer {
  /** BFS depth (1 = direct callers, 2 = indirect, 3 = transitive). */
  depth: number;
  /** Human-readable depth label. */
  label: string;
  /** Impacted nodes at this depth. */
  nodes: NexusImpactNode[];
}

/** Options for {@link getSymbolImpact}. */
export interface NexusImpactOptions {
  /** Maximum BFS traversal depth (default: 3, max: 5). */
  maxDepth?: number;
  /** When true, populate `reasons` on each node. */
  why?: boolean;
  /**
   * When true, return every coverage reason and limitation, including those of
   * files outside this answer. Default false: a bounded sample with counts.
   */
  coverageDetail?: boolean;
}

/** Command that returns the coverage detail a default impact reply omits. */
const COVERAGE_DETAIL_COMMAND = 'cleo nexus impact <symbol> --coverage-detail';

/** Result envelope for {@link getSymbolImpact}. */
export interface NexusImpactResult {
  /** Original symbol query. */
  query: string;
  /** Coverage assessed independently of detected impact. */
  coverage: KnowledgeCoverage;
  /** Project ID. */
  projectId: string;
  /** ID of the target node analyzed. */
  targetNodeId: string | null;
  /** Name of the target node. */
  targetName: string | null;
  /** Kind of the target node. */
  targetKind: string | null;
  /** File path of the target node. */
  targetFilePath: string | null;
  /** Risk level classification. */
  riskLevel: NexusRiskLevel;
  /** Total impacted nodes (all depths). */
  totalImpactedNodes: number;
  /** Maximum depth used for the traversal. */
  maxDepth: number;
  /** Whether why-reasons are populated. */
  why: boolean;
  /** Per-depth layer results. */
  impactByDepth: NexusImpactLayer[];
}

/**
 * Analyse the blast radius for a named code symbol via BFS upstream traversal.
 *
 * Resolves identifiers directly and streams names for short queries. At each
 * depth, follows the target index for callers, imports and accesses. The search
 * tracks the reached nodes and the best matching symbols.
 *
 * Coverage is judged by the files this answer rests on — the target's file and
 * every traversed caller's file (T14365) — so a failed file elsewhere cannot
 * hide callers found in analyzed files; it makes the answer `partial` instead.
 * Any coverage short of `current` returns UNKNOWN, never NONE; a project-level
 * `failed`/`missing` result returns no traversal. Ambiguous names return
 * qualified candidates.
 *
 * @param symbolName - Symbol name to analyse (partial match).
 * @param requestedProjectId - Optional Nexus project ID, inferred from coverage when absent.
 * @param repoPath   - Absolute repository root path used for freshness checks.
 * @param opts       - Traversal options.
 * @returns Impact analysis result.
 *
 * @example
 * const impact = await getSymbolImpact('dispatchFromCli', projectId, repoPath);
 * console.log(impact.riskLevel, impact.totalImpactedNodes);
 */
export async function getSymbolImpact(
  symbolName: string,
  requestedProjectId: string | undefined,
  repoPath: string,
  opts: NexusImpactOptions = {},
): Promise<NexusImpactResult> {
  const maxDepth = Math.max(
    1,
    Math.min(Number.isFinite(opts.maxDepth) ? (opts.maxDepth ?? 3) : 3, 5),
  );
  const whyFlag = opts.why ?? false;
  const assessed = await assessKnowledgeCoverage(repoPath, requestedProjectId);
  const projectId = assessed.projectId;
  const present = (scoped: KnowledgeCoverage): KnowledgeCoverage =>
    opts.coverageDetail
      ? scoped
      : compactKnowledgeCoverage(scoped, {
          reasons: 10,
          limitations: 3,
          detailsCommand: COVERAGE_DETAIL_COMMAND,
        });
  const scopeTo = (files: Iterable<string>): KnowledgeCoverage =>
    scopeKnowledgeCoverage(assessed, files, { includeUnrelated: opts.coverageDetail });
  const projectCoverage = scopeTo([]);
  const emptyResult = (coverage: KnowledgeCoverage): NexusImpactResult => ({
    query: symbolName,
    projectId,
    coverage: present(coverage),
    targetNodeId: null,
    targetName: null,
    targetKind: null,
    targetFilePath: null,
    riskLevel: 'UNKNOWN',
    totalImpactedNodes: 0,
    maxDepth,
    why: whyFlag,
    impactByDepth: [],
  });
  if (projectCoverage.status === 'failed' || projectCoverage.status === 'missing')
    return emptyResult(projectCoverage);
  const db = await getNexusDb(repoPath);
  const native = getNexusNativeDb(repoPath);
  // @sync-invariant none:local-only a missing local graph handle stops this read before traversal
  if (!native) throw new Error('The graph database is unavailable.');

  const readGraph = () => {
    const byId = db
      .select()
      .from(nexusSchema.nexusNodes)
      .where(eq(nexusSchema.nexusNodes.id, placeholder('id')))
      .prepare();
    const lookup = (id: string) => byId.get({ id });
    const direct = lookup(symbolName);
    const resolveName = () => {
      // SQLite lower() only folds ASCII. Keep JS case folding for Unicode names.
      // Only hydrate matching rows. Look for substrings in a second pass so a
      // common prefix cannot fill the heap before a late exact match.
      const names = native.prepare(`SELECT id, COALESCE(name, label) AS display FROM nexus_nodes
        WHERE kind NOT IN ('community', 'process', 'folder')`);
      const needle = symbolName.toLowerCase();
      for (const exact of [true, false]) {
        const matches = [];
        for (const row of names.iterate()) {
          const display = String(row['display']).toLowerCase();
          if (exact ? display === needle : display.includes(needle)) {
            const node = lookup(String(row['id']));
            if (node) matches.push(node);
          }
        }
        if (matches.length) return resolveKnowledgeSymbol(symbolName, matches);
      }
      return null;
    };
    const targetNode =
      direct && direct.kind !== 'community' && direct.kind !== 'process' ? direct : resolveName();
    if (!targetNode) return null;
    const targetId = targetNode.id;
    const targetLabel = targetNode.name ?? targetNode.label;

    // Preserve first-edge wins across duplicate paths. The target index already
    // orders a target's incoming relations by rowid.
    const incoming =
      native.prepare(`SELECT r.source_id, n.name, n.kind, n.file_path ${whyFlag ? ', r.type, w.weight' : ''}
      FROM nexus_relations r
      ${whyFlag ? 'LEFT JOIN nexus_relation_weights w ON w.relation_id = r.id' : ''}
      LEFT JOIN nexus_nodes n ON n.id = r.source_id AND n.kind NOT IN ('community','process')
      WHERE r.target_id = ? AND r.type IN ('calls','imports','accesses')
      ORDER BY r.rowid`);
    const incomingCount = whyFlag
      ? native.prepare(`SELECT count(*) AS total FROM nexus_relations
      WHERE target_id = ? AND type IN ('calls','imports','accesses')`)
      : undefined;

    // BFS traversal
    const visited = new Set<string>([targetId]);
    const queue: Array<{ id: string; depth: number }> = [{ id: targetId, depth: 0 }];
    const impactByDepth: NexusImpactNode[][] = [];

    for (let i = 0; i < queue.length; i++) {
      const item = queue[i]!;
      for (const edge of incoming.iterate(item.id)) {
        const callerId = String(edge['source_id']);
        if (visited.has(callerId)) continue;
        visited.add(callerId);
        const depth = item.depth + 1;
        const reasons: string[] = [];
        if (incomingCount) {
          const calls = Number(incomingCount.get(callerId)?.['total'] ?? 0);
          const weight = Number(edge['weight'] ?? 0);
          if (calls > 0) {
            reasons.push(`called by ${calls} place${calls === 1 ? '' : 's'}`);
          }
          if (weight > 0) {
            reasons.push(`strength=${weight.toFixed(3)} via ${edge['type']}`);
          } else {
            reasons.push(`edge type ${edge['type']} (weight=0 — no plasticity yet)`);
          }
          reasons.push(`depth=${depth} hop from target ${targetLabel}`);
        }
        if (!impactByDepth[depth - 1]) impactByDepth[depth - 1] = [];
        impactByDepth[depth - 1].push({
          nodeId: callerId,
          name: String(edge['name'] ?? callerId),
          kind: String(edge['kind'] ?? 'unknown'),
          filePath: edge['file_path'] ? String(edge['file_path']) : null,
          reasons,
        });
        if (depth < maxDepth) queue.push({ id: callerId, depth });
      }
    }

    return { targetNode, impactByDepth, totalImpact: visited.size - 1 };
  };
  // Keep every probe on one snapshot. A task may already hold a transaction
  // across an await on this connection. Only begin and end our own read.
  const traversal = native.isTransaction ? readGraph() : db.transaction(readGraph);
  if (!traversal) {
    recordKnowledgeGap(projectCoverage, 'missing', `No indexed symbol matches '${symbolName}'.`);
    return emptyResult(projectCoverage);
  }
  const { targetNode, impactByDepth, totalImpact } = traversal;
  const answerFiles = [targetNode.filePath, ...impactByDepth.flat().map((node) => node.filePath)];
  const coverage = scopeTo(answerFiles.filter((path): path is string => path !== null));
  const riskLevel: NexusRiskLevel =
    coverage.status !== 'current'
      ? 'UNKNOWN'
      : totalImpact === 0
        ? 'NONE'
        : totalImpact <= 3
          ? 'LOW'
          : totalImpact <= 10
            ? 'MEDIUM'
            : totalImpact <= 25
              ? 'HIGH'
              : 'CRITICAL';

  const depthLabels = [
    'DIRECT CALLERS (potentially affected)',
    'LIKELY AFFECTED',
    'MAY NEED TESTING',
  ];
  const layers: NexusImpactLayer[] = impactByDepth.map((layer, i) => ({
    depth: i + 1,
    label: depthLabels[i] ?? `depth ${i + 1}`,
    nodes: layer,
  }));

  return {
    query: symbolName,
    projectId,
    coverage: present(coverage),
    targetNodeId: targetNode.id,
    targetName: targetNode['name'],
    targetKind: targetNode['kind'],
    targetFilePath: targetNode['filePath'],
    riskLevel,
    totalImpactedNodes: totalImpact,
    maxDepth,
    why: whyFlag,
    impactByDepth: layers,
  };
}

// ---------------------------------------------------------------------------
// EngineResult-returning wrappers (T1569 / ADR-057 / ADR-058)
// ---------------------------------------------------------------------------

/**
 * Analyze impact of changing a symbol (SQL BFS implementation).
 *
 * Runs BFS from the target symbol to find all symbols that would be affected
 * by changes to it, optionally with detailed reasons.
 *
 * @param projectRoot - Explicit project root whose graph and coverage are assessed.
 * @param params - Shared impact query, project identity, reasons, and depth options.
 * @returns Impact result or structured symbol ambiguity/error details.
 * @remarks Project binding is explicit and never falls back to the process working directory.
 * @example
 * ```ts
 * const params: NexusImpactParams = { symbol: 'entryPoint', depth: 2 };
 * const result = await nexusImpact('/workspace/project', params);
 * ```
 * @task T1569
 */
export async function nexusImpact(
  projectRoot: string,
  params: NexusImpactParams,
): Promise<EngineResult<ImpactOperationResult>> {
  try {
    const impact = await getSymbolImpact(params.symbol, params.projectId, projectRoot, {
      why: params.why,
      maxDepth: params.depth,
      coverageDetail: params.coverageDetail,
    });
    return engineSuccess({
      query: params.symbol,
      projectId: impact.projectId,
      coverage: impact.coverage,
      targetNodeId: impact.targetNodeId,
      targetLabel: impact.targetName,
      why: impact.why,
      riskLevel: impact.riskLevel,
      totalImpact: impact.totalImpactedNodes,
      maxDepth: impact.maxDepth,
      affected: impact.impactByDepth.flatMap((layer) =>
        layer.nodes.map((node) => ({
          nodeId: node.nodeId,
          label: node.name,
          kind: node.kind,
          filePath: node.filePath,
          depth: layer.depth,
          reasons: node.reasons,
        })),
      ),
    });
  } catch (error) {
    if (error instanceof KnowledgeSymbolAmbiguityError) {
      return engineError(error.code, error.message, { details: { candidates: error.candidates } });
    }
    return engineError('E_INTERNAL', error instanceof Error ? error.message : String(error));
  }
}
