/**
 * BRAIN Search — Layer 1 compact search + budget-aware hybrid retrieval.
 *
 * Provides two search entry points:
 * - searchBrainCompact: token-efficient index-level search (~50 tokens/hit)
 * - retrieveWithBudget: multi-strategy (FTS5 + vector + graph) within a token budget
 *
 * @task T5131
 * @epic T5149
 */

import type { DatabaseSync } from 'node:sqlite';
import type {
  BrainCompactHit,
  BudgetedEntry,
  BudgetedResult,
  BudgetedRetrievalOptions,
  SearchBrainCompactParams,
  SearchBrainCompactResult,
} from '@cleocode/contracts';
import { memoryFindHitNext } from '../../mvi-helpers.js';
import { captureProjectScope, worktreeScope } from '../../project-scope.js';
import { ISO_UTC_SQL_FORMAT, isoBound, toIsoUtc } from '../brain-dates.js';
import {
  hybridSearchWithStatus,
  recallEligibleDate,
  searchBrain,
  warnNotByMeaning,
  wordsFoundEnough,
} from '../brain-search.js';
import {
  MEANING_HITS,
  searchesWithProvider,
  searchSimilarAfterWords,
} from '../brain-similarity.js';
import {
  autoRowExclusionClause,
  EXCLUDE_SESSION_GRADES,
  isCurrentMemoryEntry,
  memoryEligibilityClause,
} from '../eligibility.js';
import {
  MATCH_WEIGHTS,
  rankFtsAcrossTables,
  recentSince,
  TEXT_MATCH,
  UNSCORED_QUALITY,
  weighMatch,
} from '../recall-ranking.js';
import { scheduleRetrievalTelemetry } from './telemetry.js';

// Re-export budget types so callers that import from brain-retrieval.ts keep working.
export type { BudgetedEntry, BudgetedResult, BudgetedRetrievalOptions } from '@cleocode/contracts';

// ============================================================================
// Layer 1: Compact Search
// ============================================================================

/**
 * Token-efficient compact search across BRAIN tables.
 * Returns index-level hits (~50 tokens per result).
 *
 * Delegates to searchBrain() from brain-search.ts for FTS5/LIKE search,
 * then projects results to a compact format with optional date filtering.
 *
 * @param projectRoot - Project root directory
 * @param params - Search parameters
 * @param telemetry - Defer logging when a caller will rank these hits with other sources.
 * @param decisionEvidence - Fill remaining slots with decision observations, pool
 * them for a caller's cross-source ranking, or omit them for formal-only lists.
 * @param skipVectors - The caller searches the vectors itself (T16150).
 * @returns Compact search results with token estimate
 * @remarks Explicit project ownership and the inherited operation lifetime are
 * captured before asynchronous reads. The optional retrieval-log write is
 * registered before return so the existing background barrier can await it; the
 * returned rows are never written (T13947).
 * Session attribution is resolved before scheduling. Telemetry remains best-effort;
 * this result does not claim durable telemetry outcomes or complete runtime callers.
 *
 * @example
 * ```ts
 * // Search for observations related to authentication decisions.
 * // Returns compact hits (~50 tokens each) from BRAIN tables.
 * const result = await searchBrainCompact('/path/to/project', {
 *   query: 'authentication decisions',
 *   limit: 5,
 *   tables: ['decisions', 'observations'],
 * });
 *
 * // Result shape: { results: BrainCompactHit[], total: number, tokensEstimated: number }
 * console.assert(typeof result.total === 'number', 'total is a number');
 * console.assert(Array.isArray(result.results), 'results is an array');
 * console.assert(typeof result.tokensEstimated === 'number', 'tokensEstimated present');
 * ```
 */
export async function searchBrainCompact(
  projectRoot: string,
  params: SearchBrainCompactParams,
  telemetry: 'immediate' | 'defer' = 'immediate',
  decisionEvidence: 'fill' | 'pool' | 'omit' = 'fill',
  skipVectors = false,
): Promise<SearchBrainCompactResult> {
  const scope = captureProjectScope(projectRoot, worktreeScope.getStore());
  return worktreeScope.run(scope, async () => {
    const result = await searchBrainCompactScoped(scope.worktreeRoot, params, skipVectors);
    applyPartialMatchPolicy(result, params.includePartial);
    // T15461: never turn observations into formal decisions. A mixed search
    // already reads observations. Recency is a chronological table scan.
    const remaining =
      (params.limit ?? 10) - (decisionEvidence === 'pool' ? 0 : result.results.length);
    if (
      decisionEvidence !== 'omit' &&
      remaining > 0 &&
      params.tables?.includes('decisions') &&
      !params.tables.includes('observations') &&
      params.agent === undefined &&
      params.mode !== 'recency' &&
      params.query.trim()
    ) {
      const { getBrainNativeDb } = await import('../../store/memory-sqlite.js');
      const db = getBrainNativeDb(scope.worktreeRoot);
      if (db) {
        const { findDecisionObservations } = await import('../global-brain.js');
        const observations = findDecisionObservations(db, { ...params, limit: remaining });
        result.results.push(...observations);
        result.total += observations.length;
        result.tokensEstimated += observations.length * 50;
      }
    }
    if (telemetry === 'immediate' && params.mode !== 'recency' && result.results.length) {
      await scheduleRetrievalTelemetry(
        scope.worktreeRoot,
        params.query,
        result.results.map((hit) => hit.id),
        result.results.some((hit) => hit.rrfScore !== undefined) ? 'find-rrf' : 'find',
        result.results.length * 50,
      );
    }
    return result;
  });
}

/** Count eligible fallback hits after source filtering, before retrieval telemetry. */
export function applyPartialMatchPolicy(
  result: SearchBrainCompactResult,
  includePartial = false,
): void {
  const count = result.results.filter((hit) => hit.partial).length;
  if (!count) return;
  result.partialMatches = {
    atLeast: count,
    included: includePartial === true,
    flag: '--include-partial',
    parameter: 'includePartial',
  };
  if (includePartial !== true) {
    result.results = result.results.filter((hit) => !hit.partial);
    result.total = result.results.length;
    result.tokensEstimated = result.total * 50;
  }
}

async function searchBrainCompactScoped(
  projectRoot: string,
  params: SearchBrainCompactParams,
  skipVectors: boolean,
): Promise<SearchBrainCompactResult> {
  if (params.agent && params.tables?.some((table) => table !== 'observations'))
    throw new Error('Agent provenance filtering only supports observations');
  const result = await searchBrainCompactCurrent(projectRoot, params, skipVectors);
  if (
    params.includeHistory ||
    params.agent ||
    (params.tables && !params.tables.includes('decisions')) ||
    !params.query.trim()
  )
    return result;
  const historical = await searchBrain(projectRoot, params.query, {
    questionFallback: params.includePartial,
    tables: ['decisions'],
    limit: Math.max(params.limit ?? 10, 10),
    includeHistory: true,
    peerId: params.peerId,
    includeGlobal: params.includeGlobal,
  });
  const { getBrainAccessor } = await import('../../store/memory-accessor.js');
  const accessor = await getBrainAccessor(projectRoot);
  const partial = historical.partialTypes?.includes('decision') === true;
  for (const match of historical.decisions) {
    // FTS and LIKE already read the native row. Only a linked decision can
    // lead to a successor. Keep the full lookup if the column is absent.
    if (match.supersededBy === null) continue;
    let decision = await accessor.getDecision(match.id);
    const seen = new Set<string>();
    while (decision?.supersededBy && !seen.has(decision.id) && seen.size < 32) {
      seen.add(decision.id);
      decision = await accessor.getDecision(decision.supersededBy);
    }
    if (!decision || decision.id === match.id || !isCurrentMemoryEntry(decision)) continue;
    if (
      params.peerId &&
      decision.peerId !== params.peerId &&
      !(params.includeGlobal !== false && decision.peerId === 'global')
    )
      continue;
    const date = toIsoUtc(decision.createdAt ?? '');
    const histSince = isoBound(params.since);
    const histStart = isoBound(params.dateStart);
    const histEnd = isoBound(params.dateEnd);
    if (
      (histSince && date < histSince) ||
      (histStart && date < histStart) ||
      (histEnd && date > histEnd)
    )
      continue;
    const existing = result.results.find(
      (hit) => hit.id === decision.id && hit.type === 'decision',
    );
    if (existing) {
      if (partial && !existing.partial) continue;
      if (!partial) delete existing.partial;
      existing.matchedHistoricalIds = [...(existing.matchedHistoricalIds ?? []), match.id];
    } else {
      result.results.unshift({
        id: decision.id,
        type: 'decision',
        title: decision.decision.slice(0, 80),
        date,
        ...(partial ? { partial: true as const } : {}),
        matchedHistoricalIds: [match.id],
        _next: memoryFindHitNext(decision.id),
      });
    }
  }
  if (partial) result.results.sort((a, b) => Number(!!a.partial) - Number(!!b.partial));
  result.results = result.results.slice(0, params.limit ?? 10);
  result.total = result.results.length;
  result.tokensEstimated = result.total * 50;
  return result;
}

async function searchBrainCompactCurrent(
  projectRoot: string,
  params: SearchBrainCompactParams,
  skipVectors: boolean,
): Promise<SearchBrainCompactResult> {
  const {
    query,
    limit,
    tables,
    dateStart: rawDateStart,
    dateEnd: rawDateEnd,
    agent,
    useRRF = true,
    peerId,
    includeGlobal,
    mode,
    since: rawSince,
    includeHistory = false,
  } = params;
  // T14900: stored dates print as ISO-8601 UTC, so the bounds compare as ISO too.
  const dateStart = isoBound(rawDateStart);
  const dateEnd = isoBound(rawDateEnd);
  const since = isoBound(rawSince);

  if (!query?.trim()) {
    return { results: [], total: 0, tokensEstimated: 0 };
  }

  const effectiveLimit = limit ?? 10;

  // T418: agent filter always forces FTS-only on observations table
  const agentFilter = agent !== undefined && agent !== null;

  // ----- T1900: recency mode — ORDER BY created_at DESC, no BM25/RRF -----
  if (mode === 'recency' && !agentFilter) {
    const { getBrainDb, getBrainNativeDb } = await import('../../store/memory-sqlite.js');
    await getBrainDb(projectRoot);
    const nativeDb = getBrainNativeDb(projectRoot);

    if (!nativeDb) {
      return { results: [], total: 0, tokensEstimated: 0 };
    }

    // Determine which tables to query
    const targetTables =
      tables && tables.length > 0
        ? tables
        : (['observations', 'learnings', 'patterns', 'decisions'] as const);
    const results: BrainCompactHit[] = [];
    for (const table of targetTables) {
      const titleColumn =
        table === 'decisions'
          ? 'decision'
          : table === 'learnings'
            ? 'insight'
            : table === 'patterns'
              ? 'pattern'
              : 'title';
      const dateColumn = table === 'patterns' ? 'extracted_at' : 'created_at';
      const filters: string[] = table === 'learnings' ? [EXCLUDE_SESSION_GRADES] : [];
      const values: string[] = [];
      if (peerId) {
        filters.push(
          includeGlobal === false ? 'peer_id = ?' : "(peer_id = ? OR peer_id = 'global')",
        );
        values.push(peerId);
      }
      // A column holds SQLite-form (local) and ISO (synced) rows; compare them in one form.
      const isoColumn = `COALESCE(strftime('${ISO_UTC_SQL_FORMAT}', ${dateColumn}), ${dateColumn})`;
      for (const lower of [since, dateStart]) {
        if (lower) {
          filters.push(`${isoColumn} >= ?`);
          values.push(lower);
        }
      }
      if (dateEnd) {
        filters.push(`${isoColumn} <= ?`);
        values.push(dateEnd);
      }
      const constraints = filters.length ? ` AND ${filters.join(' AND ')}` : '';
      const rows = nativeDb
        .prepare(
          `SELECT id, ${titleColumn} AS title, ${dateColumn} AS created_at FROM main.brain_${table} WHERE 1=1${memoryEligibilityClause(table, undefined, includeHistory)}${autoRowExclusionClause(table)}${constraints} ORDER BY ${dateColumn} DESC LIMIT ?`,
        )
        .all(...values, effectiveLimit * 2);
      for (const row of rows) {
        if (
          typeof row.id !== 'string' ||
          typeof row.title !== 'string' ||
          typeof row.created_at !== 'string'
        ) {
          throw new Error(`Invalid source row in brain_${table}`);
        }
        results.push({
          id: row.id,
          type:
            table === 'decisions'
              ? 'decision'
              : table === 'patterns'
                ? 'pattern'
                : table === 'learnings'
                  ? 'learning'
                  : 'observation',
          title: row.title.slice(0, 80),
          date: toIsoUtc(row.created_at),
          relevance: 0,
        });
      }
    }

    // Sort globally by date descending, then trim to limit
    results.sort((a, b) => (b.date > a.date ? 1 : b.date < a.date ? -1 : 0));
    const trimmed = results.slice(0, effectiveLimit);

    for (const hit of trimmed) {
      hit._next = memoryFindHitNext(hit.id);
    }

    return { results: trimmed, total: trimmed.length, tokensEstimated: trimmed.length * 50 };
  }

  // ----- RRF path (default or mode=hybrid) -----
  if (
    !includeHistory &&
    ((useRRF && !agentFilter && mode !== 'lexical') || (mode === 'hybrid' && !agentFilter))
  ) {
    // One fused list (T13948): FTS of all tables ranked together by recency and
    // source, plus vector and graph hits. The hybrid search applies quality, peer,
    // lifecycle and auto-row gating to every source and returns row dates.
    // T16150: nearness is no whole match, so the model is not loaded for exact hits only.
    const onDemand = !searchesWithProvider();
    const exactOnly = !skipVectors && !params.includePartial && onDemand;
    const inWindow = (date: string) =>
      !date ||
      ((!since || date >= since) &&
        (!dateStart || date >= dateStart) &&
        (!dateEnd || date <= dateEnd));
    const hybrid = await hybridSearchWithStatus(query, projectRoot, {
      questionFallback: params.includePartial,
      limit: effectiveLimit * 2,
      tables,
      peerId,
      includeGlobal,
      skipVectors: skipVectors || exactOnly,
      keepsDate: (date) => inWindow(toIsoUtc(date)),
    });
    const rrfResults = hybrid.results;
    const meaningSearch = exactOnly ? 'exact-only' : hybrid.meaningSearch;

    // Apply table filter when specified (map singular type names to plural table names)
    const singularToTable: Record<string, string> = {
      decision: 'decisions',
      pattern: 'patterns',
      learning: 'learnings',
      observation: 'observations',
    };

    // Compute min-max normalization bounds for BM25 rank → bm25Score.
    const ftsRanks = rrfResults.map((r) => r.ftsRank ?? undefined).filter((v) => v !== undefined);
    const maxFtsRank = ftsRanks.length > 0 ? Math.max(...ftsRanks) : 0;

    // Compute min-max bounds for rrfScore normalization for `relevance` field.
    const rrfScores = rrfResults.map((r) => r.score);
    const minRrf = rrfScores.length > 0 ? Math.min(...rrfScores) : 0;
    const maxRrf = rrfScores.length > 0 ? Math.max(...rrfScores) : 0;
    const rrfRange = maxRrf - minRrf;

    let results: BrainCompactHit[] = rrfResults
      .map((r) => {
        const bm25Score =
          r.ftsRank !== undefined ? 1 - (maxFtsRank > 0 ? r.ftsRank / maxFtsRank : 0) : 0;
        const rrfScore = r.score;
        const relevance = rrfRange > 0 ? (r.score - minRrf) / rrfRange : r.score;
        return {
          id: r.id,
          ...(r.partial ? { partial: true as const } : {}),
          ...(onDemand && meaningSearch === 'used' && r.vecRank !== undefined
            ? { byMeaning: true as const }
            : {}),
          type: r.type as 'decision' | 'pattern' | 'learning' | 'observation',
          title: r.title.slice(0, 80),
          date: toIsoUtc(r.date ?? ''),
          relevance,
          rrfScore,
          bm25Score,
        };
      })
      .filter((r) => r.type in singularToTable);

    if (tables && tables.length > 0) {
      results = results.filter((r) =>
        tables.includes(
          singularToTable[r.type] as 'decisions' | 'patterns' | 'learnings' | 'observations',
        ),
      );
    }

    // Apply date filters client-side (T1900: since also applied here)
    results = results.filter((r) => inWindow(r.date));

    results = results.slice(0, effectiveLimit);

    for (const hit of results) {
      hit._next = memoryFindHitNext(hit.id);
    }

    return {
      ...(meaningSearch ? { meaningSearch } : {}),
      results,
      total: results.length,
      tokensEstimated: results.length * 50,
    };
  }

  // ----- FTS-only path (useRRF=false or agent filter) -----
  const effectiveTables = agentFilter
    ? (['observations'] as Array<'decisions' | 'patterns' | 'learnings' | 'observations'>)
    : tables;

  const searchResult = await searchBrain(projectRoot, query, {
    questionFallback: params.includePartial,
    limit: effectiveLimit,
    tables: effectiveTables,
    peerId,
    includeGlobal,
    includeHistory,
  });

  // T418: the agent filter applies to observations only.
  if (agentFilter) {
    searchResult.observations = searchResult.observations.filter(
      (o) => (o.agent ?? null) === agent,
    );
  }

  // One list across tables, ranked by BM25 order, recency and source (T13948).
  let results: BrainCompactHit[] = rankFtsAcrossTables(searchResult).map((hit) => ({
    id: hit.id,
    ...(searchResult.partialTypes?.some((t) => t === hit.type) ? { partial: true as const } : {}),
    type: hit.type as BrainCompactHit['type'],
    title: hit.title.slice(0, 80),
    date: toIsoUtc(hit.date),
  }));

  // Apply date filters client-side if provided (T1900: since also applied here)
  if (since) results = results.filter((r) => r.date >= since);
  if (dateStart) results = results.filter((r) => r.date >= dateStart);
  if (dateEnd) results = results.filter((r) => r.date <= dateEnd);

  if (searchResult.partialTypes) results.sort((a, b) => Number(!!a.partial) - Number(!!b.partial));
  results = results.slice(0, effectiveLimit);

  // Enrich each hit with _next progressive disclosure directives
  for (const hit of results) {
    hit._next = memoryFindHitNext(hit.id);
  }

  return {
    results,
    total: results.length,
    tokensEstimated: results.length * 50,
  };
}

// ============================================================================
// Budget-Aware Retrieval (T549 Wave 3-A)
// ============================================================================

/** Default token budget for `retrieveWithBudget` (characters / 4 ≈ tokens). */
const DEFAULT_TOKEN_BUDGET = 500;

/**
 * Budget-aware hybrid retrieval combining FTS5, vector KNN, and graph neighbor scores.
 *
 * Strategy (parallel where possible):
 *   A. FTS5 BM25 search (always)  — keyword precision (50% weight)
 *   B. Vector KNN search (optional) — semantic recall (40% weight, skipped if no embeddings;
 *      a process without an embedding provider loads the model for it only when the words
 *      found too little, T16150)
 *   C. Graph neighbors (optional) — associative context (10% weight, skipped if graph empty)
 *
 * Score fusion: final = (fts*0.50 + vec*0.40 + graph*0.10) × qualityScore
 * Recency boost: +0.05 for entries updated in last 7 days.
 * Type priority: procedural entries get +0.10 (always-useful rules).
 *
 * Budget enforcement:
 *   - Rank top-50 candidates by fused score.
 *   - Walk list, accumulate token cost (≈ textLen/4), stop at budget.
 *   - Episodic entries dropped first when budget is tight.
 *   - Vectors searched on demand follow a weak match of the words, so their entries keep
 *     up to half of the budget and stand between those of the words (T16150).
 *
 * A pure read: no citation or `updated_at` write on the returned rows (T13947).
 *
 * @param projectRoot - Project root directory
 * @param query - Text to search for
 * @param tokenBudget - Maximum tokens to spend on results (default 500)
 * @param options - Optional filters (types, tiers, verified)
 * @returns Retrieved entries within budget with token accounting, and `meaningSearch`
 *   unless the query is empty
 * @remarks Explicit project scope and inherited execution are captured before
 * reads.
 * @example
 * ```ts
 * const result = await retrieveWithBudget(projectRoot, 'authentication', 500);
 * ```
 */
export async function retrieveWithBudget(
  projectRoot: string,
  query: string,
  tokenBudget = DEFAULT_TOKEN_BUDGET,
  options?: BudgetedRetrievalOptions,
): Promise<BudgetedResult> {
  const scope = captureProjectScope(projectRoot, worktreeScope.getStore());
  return worktreeScope.run(scope, () =>
    retrieveWithBudgetScoped(scope.worktreeRoot, query, tokenBudget, options),
  );
}

async function retrieveWithBudgetScoped(
  projectRoot: string,
  query: string,
  tokenBudget: number,
  options?: BudgetedRetrievalOptions,
): Promise<BudgetedResult> {
  if (!query?.trim()) {
    return { entries: [], tokensUsed: 0, tokensRemaining: tokenBudget, excluded: 0 };
  }

  // -------------------------------------------------------------------------
  // Run the search strategies, the vectors after the words
  // -------------------------------------------------------------------------
  // The filters below, for a row that the words found: an unknown type or tier passes.
  const passes = (row: { memoryType?: string | null; memoryTier?: string | null }) =>
    (!options?.types?.length ||
      !row.memoryType ||
      options.types.some((type) => type === row.memoryType)) &&
    (!options?.tiers?.length ||
      !row.memoryTier ||
      options.tiers.some((tier) => tier === row.memoryTier));
  const onDemand = !searchesWithProvider();
  const words = searchBrain(projectRoot, query, { limit: 30 });
  const [ftsResult, vector, graphNeighbors] = await Promise.all([
    // A. FTS5
    words,
    // B. Vector KNN (degrades gracefully when unavailable)
    words.then((found) =>
      searchSimilarAfterWords(query, projectRoot, 20, () =>
        wordsFoundEnough(query, {
          ...found,
          decisions: found.decisions.filter(passes),
          patterns: found.patterns.filter(passes),
          learnings: found.learnings.filter(passes),
          observations: found.observations.filter(passes),
        }),
      ),
    ),
    // C. Graph neighbors from top FTS hit
    Promise.resolve([] as Array<{ id: string; graphScore: number }>),
  ]);
  if (vector.unavailable) warnNotByMeaning(vector.unavailable);

  // -------------------------------------------------------------------------
  // Build ID → score map from FTS results
  // -------------------------------------------------------------------------
  interface ScoredEntry {
    id: string;
    type: string;
    title: string;
    text: string;
    ftsScore: number;
    vecScore: number;
    graphScore: number;
    qualityScore: number;
    memoryTier?: string;
    memoryType?: string;
    updatedAt?: string;
  }

  const candidateMap = new Map<string, ScoredEntry>();

  for (const d of ftsResult.decisions) {
    const id = d.id;
    candidateMap.set(id, {
      id,
      type: 'decision',
      title: d.decision.slice(0, 120),
      text: `${d.decision} — ${d.rationale}`,
      ftsScore: TEXT_MATCH,
      vecScore: 0,
      graphScore: 0,
      qualityScore: d.qualityScore ?? UNSCORED_QUALITY,
      memoryTier: d.memoryTier ?? undefined,
      memoryType: d.memoryType ?? undefined,
      updatedAt: d.updatedAt ?? undefined,
    });
  }

  for (const p of ftsResult.patterns) {
    const id = p.id;
    candidateMap.set(id, {
      id,
      type: 'pattern',
      title: p.pattern.slice(0, 120),
      text: `${p.pattern} — ${p.context}`,
      ftsScore: TEXT_MATCH,
      vecScore: 0,
      graphScore: 0,
      qualityScore: p.qualityScore ?? UNSCORED_QUALITY,
      memoryTier: p.memoryTier ?? undefined,
      memoryType: p.memoryType ?? undefined,
      updatedAt: p.updatedAt ?? undefined,
    });
  }

  for (const l of ftsResult.learnings) {
    const id = l.id;
    candidateMap.set(id, {
      id,
      type: 'learning',
      title: l.insight.slice(0, 120),
      text: `${l.insight} (source: ${l.source})`,
      ftsScore: TEXT_MATCH,
      vecScore: 0,
      graphScore: 0,
      qualityScore: l.qualityScore ?? UNSCORED_QUALITY,
      memoryTier: l.memoryTier ?? undefined,
      memoryType: l.memoryType ?? undefined,
      updatedAt: l.updatedAt ?? undefined,
    });
  }

  for (const o of ftsResult.observations) {
    const id = o.id;
    candidateMap.set(id, {
      id,
      type: 'observation',
      title: o.title.slice(0, 120),
      text: o.narrative ?? o.title,
      ftsScore: TEXT_MATCH,
      vecScore: 0,
      graphScore: 0,
      qualityScore: o.qualityScore ?? UNSCORED_QUALITY,
      memoryTier: o.memoryTier ?? undefined,
      memoryType: o.memoryType ?? undefined,
      updatedAt: o.updatedAt ?? undefined,
    });
  }

  // B. Merge vector scores (distance → similarity: similarity = 1 - distance).
  // A vector-only hit passes the gate FTS hits passed in searchBrain (T13968).
  const { getBrainNativeDb } = await import('../../store/memory-sqlite.js');
  const nativeDb = getBrainNativeDb(projectRoot);
  // A vector hit carries no type or tier, so a filter asks its row; an unknown one fails (T16150).
  const types = options?.types ?? [];
  const tiers = options?.tiers ?? [];
  const isOneOf = (column: string, wanted: string[]) =>
    wanted.length ? ` AND ${column} IN (${wanted.map(() => '?').join(', ')})` : '';
  const rowPasses = (db: DatabaseSync, type: string, id: string) =>
    (!types.length && !tiers.length) ||
    db
      .prepare(
        `SELECT 1 FROM main.brain_${type}s WHERE id = ?${isOneOf('memory_type', types)}${isOneOf('memory_tier', tiers)}`,
      )
      .get(id, ...types, ...tiers) !== undefined;
  for (const v of vector.results) {
    const simScore = Math.max(0, 1 - v.distance);
    const existing = candidateMap.get(v.id);
    if (existing) {
      existing.vecScore = simScore;
    } else if (
      nativeDb &&
      recallEligibleDate(nativeDb, v.type, v.id) !== null &&
      rowPasses(nativeDb, v.type, v.id)
    ) {
      candidateMap.set(v.id, {
        id: v.id,
        type: v.type,
        title: v.title.slice(0, 120),
        text: v.text,
        ftsScore: 0,
        vecScore: simScore,
        graphScore: 0,
        qualityScore: UNSCORED_QUALITY,
        memoryTier: undefined,
        memoryType: undefined,
      });
    }
  }

  // C. Merge graph scores
  for (const g of graphNeighbors) {
    const existing = candidateMap.get(g.id);
    if (existing) {
      existing.graphScore = g.graphScore;
    }
  }

  // -------------------------------------------------------------------------
  // Score fusion + ranking
  // -------------------------------------------------------------------------
  const since = recentSince();

  const candidates = Array.from(candidateMap.values()).map((c) => {
    const match =
      c.ftsScore * MATCH_WEIGHTS.text +
      c.vecScore * MATCH_WEIGHTS.vector +
      c.graphScore * MATCH_WEIGHTS.graph;
    let score = weighMatch(match, c, since);

    // Type priority boost for procedural entries (always-useful rules)
    if (c.memoryType === 'procedural' || c.type === 'pattern') {
      score += 0.1;
    }

    return { ...c, score };
  });

  // -------------------------------------------------------------------------
  // Apply option filters (types, tiers, verified)
  // -------------------------------------------------------------------------

  const filtered = candidates.filter(passes);
  // Nearest first, as the vector search returned them.
  const byMeaning = onDemand ? filtered.filter((c) => c.ftsScore === 0) : [];
  const near = byMeaning.slice(0, MEANING_HITS);

  // -------------------------------------------------------------------------
  // Sort: procedural first, then by score descending
  // -------------------------------------------------------------------------
  filtered.sort((a, b) => {
    const aProcedural = a.memoryType === 'procedural' || a.type === 'pattern' ? 1 : 0;
    const bProcedural = b.memoryType === 'procedural' || b.type === 'pattern' ? 1 : 0;
    if (aProcedural !== bProcedural) return bProcedural - aProcedural;
    return b.score - a.score;
  });

  // Cap candidate list at top 50
  const topCandidates = filtered.slice(0, 50);

  // -------------------------------------------------------------------------
  // Budget enforcement — episodic entries are dropped first when budget tight
  // -------------------------------------------------------------------------

  // Sort for budget walk: procedural first, semantic second, episodic last
  const typeOrder = (c: ScoredEntry & { score: number }): number => {
    if (c.memoryType === 'procedural' || c.type === 'pattern') return 0;
    if (c.memoryType === 'semantic' || c.type === 'decision' || c.type === 'learning') return 1;
    return 2; // episodic
  };

  const budgetOrdered = [...topCandidates].sort((a, b) => {
    const orderDiff = typeOrder(a) - typeOrder(b);
    if (orderDiff !== 0) return orderDiff;
    return b.score - a.score;
  });

  let tokensUsed = 0;
  let excluded = byMeaning.length - near.length;
  const tokensOf = (candidate: ScoredEntry) => Math.ceil(candidate.text.length / 4);
  /** Take what fits into `limit` tokens, in order. */
  const take = (from: typeof candidates, limit: number): BudgetedEntry[] => {
    const taken: BudgetedEntry[] = [];
    let spent = 0;
    for (const candidate of from) {
      const entryTokens = tokensOf(candidate);
      if (spent + entryTokens > limit) {
        excluded++;
        continue;
      }
      taken.push({
        id: candidate.id,
        type: candidate.type,
        title: candidate.title,
        text: candidate.text,
        score: candidate.score,
        tokensEstimated: entryTokens,
        memoryTier: candidate.memoryTier,
        memoryType: candidate.memoryType,
      });
      spent += entryTokens;
    }
    tokensUsed += spent;
    return taken;
  };

  // As in `memory find`: what the words leave free, and at least half.
  const byWords = near.length ? budgetOrdered.filter((c) => c.ftsScore > 0) : budgetOrdered;
  const needed = byWords.reduce((sum, c) => sum + tokensOf(c), 0);
  const nearEntries = take(near, Math.max(tokenBudget - needed, Math.floor(tokenBudget / 2)));
  const wordEntries = take(byWords, tokenBudget - tokensUsed);
  // In turn, so that a caller that shows only the first few shows both.
  const result = [
    ...wordEntries.flatMap((entry, index) => [entry, ...nearEntries.slice(index, index + 1)]),
    ...nearEntries.slice(wordEntries.length),
  ];

  return {
    entries: result,
    tokensUsed,
    tokensRemaining: tokenBudget - tokensUsed,
    excluded,
    ...(vector.status ? { meaningSearch: vector.status } : {}),
  };
}
