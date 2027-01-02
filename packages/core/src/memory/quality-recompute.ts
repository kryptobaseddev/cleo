/**
 * Derived quality scores (T13059): one pass, run by dream Step 2 and by outcome
 * correlation, that rescores entries from their stored inputs.
 *
 * Reads here; writes through the sanctioned accessor
 * ({@link writeDerivedQualitiesNative}). Loaded on use, so the CLI startup
 * graph never pulls the scoring module in through the accessor (gate 39).
 *
 * Code placed in `packages/core/` per Package-Boundary Check — verified against AGENTS.md.
 *
 * @module memory/quality-recompute
 * @task T13059
 */

import type { DatabaseSync } from 'node:sqlite';
import { swallowed } from '../logger.js';
import {
  CONTRADICTION_EDGE_PENALISED_PROVENANCE,
  DERIVED_QUALITY_TABLES,
  type DerivedQualityTable,
  type DerivedQualityWrite,
  writeDerivedQualitiesNative,
} from '../store/memory-accessor.js';
import {
  BRAIN_MEMORY_TIERS,
  BRAIN_SOURCE_CONFIDENCE,
  type BrainMemoryTier,
  type BrainSourceConfidence,
} from '../store/schema/memory-schema.js';
import { typedAll } from '../store/typed-query.js';
import {
  computeDecisionQuality,
  computeLearningQuality,
  computeObservationQuality,
  computePatternQuality,
  computeRecomputedQuality,
} from './quality-scoring.js';

/** What one derived-quality pass changed (T13059). */
export interface DerivedQualityResult {
  /** Entries whose stored score changed. */
  updated: number;
  /** Changed entries with success feedback in `brain_usage_log`. */
  boosted: number;
  /** Changed entries with failure feedback in `brain_usage_log`. */
  penalized: number;
}

/** Columns every derived-quality row carries, whatever its table. */
interface DerivedQualityRow {
  id: string;
  citation_count: number | null;
  created_at: string | null;
  verified: number | null;
  quality_score: number | null;
  source_confidence: string | null;
  memory_tier: string | null;
  // brain_observations
  title?: string | null;
  narrative?: string | null;
  // brain_learnings (confidence is REAL) and brain_decisions (confidence is TEXT)
  insight?: string;
  confidence?: number | string | null;
  actionable?: number | null;
  application?: string | null;
  rationale?: string | null;
  context_task_id?: string | null;
  // brain_patterns
  type?: string;
  pattern?: string;
  context?: string | null;
  examples_json?: string | null;
}

/** Narrow a stored `source_confidence`; unknown or NULL reads as the insert default. */
function asSourceConfidence(value: string | null): BrainSourceConfidence {
  return BRAIN_SOURCE_CONFIDENCE.find((c) => c === value) ?? 'agent';
}

/** Narrow a stored `memory_tier`; NULL reads as 'medium' (legacy rows, per schema). */
function asMemoryTier(value: string | null): BrainMemoryTier {
  return BRAIN_MEMORY_TIERS.find((t) => t === value) ?? 'medium';
}

/** Per table: graph node prefix, the content columns read, and the insert-time content score. */
const DERIVED_QUALITY_SOURCES: Record<
  DerivedQualityTable,
  { node: string; columns: string; base: (row: DerivedQualityRow) => number }
> = {
  brain_observations: {
    node: 'observation',
    columns: 'title, narrative, created_at',
    base: (row) =>
      computeObservationQuality({
        text: row.narrative ?? row.title ?? '',
        title: row.title ?? null,
        sourceConfidence: asSourceConfidence(row.source_confidence),
        memoryTier: asMemoryTier(row.memory_tier),
      }),
  },
  brain_learnings: {
    node: 'learning',
    columns: 'insight, confidence, actionable, application, created_at',
    base: (row) =>
      computeLearningQuality({
        confidence: typeof row.confidence === 'number' ? row.confidence : 0.5,
        actionable: row.actionable === 1,
        insight: row.insight ?? '',
        application: row.application ?? null,
        sourceConfidence: asSourceConfidence(row.source_confidence),
        memoryTier: asMemoryTier(row.memory_tier),
      }),
  },
  brain_decisions: {
    node: 'decision',
    columns: 'confidence, rationale, context_task_id, created_at',
    base: (row) =>
      computeDecisionQuality({
        confidence: (['low', 'medium', 'high'] as const).find((c) => c === row.confidence) ?? 'low',
        rationale: row.rationale ?? null,
        contextTaskId: row.context_task_id ?? null,
        sourceConfidence: asSourceConfidence(row.source_confidence),
        memoryTier: asMemoryTier(row.memory_tier),
      }),
  },
  brain_patterns: {
    node: 'pattern',
    columns: 'type, pattern, context, examples_json, extracted_at AS created_at',
    base: (row) =>
      computePatternQuality({
        type: row.type ?? '',
        pattern: row.pattern ?? '',
        context: row.context ?? null,
        examples_json: row.examples_json ?? null,
        sourceConfidence: asSourceConfidence(row.source_confidence),
        memoryTier: asMemoryTier(row.memory_tier),
      }),
  },
};

/**
 * Write the derived quality score of every live entry that has a dynamic
 * input (T13059): a citation, or used-in-task feedback in `brain_usage_log`.
 *
 * The score comes from {@link computeRecomputedQuality} over the row's stored
 * content, `source_confidence`, `memory_tier`, `citation_count`, age,
 * `verified`, its `brain_usage_log` feedback, and its recorded, non-reversed
 * contradiction penalties (`contradicts` edges with provenance
 * {@link CONTRADICTION_EDGE_PENALISED_PROVENANCE}). It never builds on the stored score, so it never ratchets. A row is
 * written, with `updated_at`, only when its derived score differs from the
 * stored one: a second pass writes nothing and adds nothing to the sync
 * journal. Entries with no dynamic input keep their stored score. Dream Step 2
 * and outcome correlation both use this one pass, so they always agree.
 *
 * @param nativeDb - The project brain handle.
 * @param nowMs - Reference time in epoch milliseconds.
 * @returns Counts of changed entries.
 * @example
 * ```ts
 * const { updated } = recomputeDerivedQualities(nativeDb, Date.now());
 * ```
 */
export function recomputeDerivedQualities(
  nativeDb: DatabaseSync,
  nowMs: number,
): DerivedQualityResult {
  const result: DerivedQualityResult = { updated: 0, boosted: 0, penalized: 0 };
  const now = new Date(nowMs).toISOString().replace('T', ' ').slice(0, 19);

  const feedback = new Map<string, { success: boolean; failure: boolean }>();
  let haveUsageLog = true;
  try {
    const rows = typedAll<{ entry_id: string; success: number; failure: number }>(
      nativeDb.prepare(
        `SELECT entry_id,
                MAX(CASE WHEN outcome = 'success' THEN 1 ELSE 0 END) AS success,
                MAX(CASE WHEN outcome = 'failure' THEN 1 ELSE 0 END) AS failure
         FROM main.brain_usage_log
         WHERE used > 0 AND outcome IN ('success', 'failure')
         GROUP BY entry_id`,
      ),
    );
    for (const row of rows) {
      feedback.set(row.entry_id, { success: row.success === 1, failure: row.failure === 1 });
    }
  } catch (err) {
    swallowed('quality-recompute.recomputeDerivedQualities', err);
    haveUsageLog = false; // usage log not created yet: no feedback input
  }

  const penalties = new Map<string, number>();
  try {
    const rows = typedAll<{ from_id: string; n: number }>(
      nativeDb.prepare(
        `SELECT from_id, COUNT(*) AS n FROM main.brain_page_edges
         WHERE edge_type = 'contradicts' AND provenance = ?
         GROUP BY from_id`,
      ),
      CONTRADICTION_EDGE_PENALISED_PROVENANCE,
    );
    for (const row of rows) penalties.set(row.from_id, row.n);
  } catch (err) {
    swallowed('quality-recompute.recomputeDerivedQualities', err);
    /* graph table unavailable: no contradiction input */
  }

  const writes: DerivedQualityWrite[] = [];
  const counted: Array<{ success: boolean; failure: boolean }> = [];
  for (const table of DERIVED_QUALITY_TABLES) {
    const source = DERIVED_QUALITY_SOURCES[table];
    const withFeedback = haveUsageLog
      ? ` OR id IN (SELECT entry_id FROM main.brain_usage_log
                     WHERE used > 0 AND outcome IN ('success', 'failure'))`
      : '';
    let rows: DerivedQualityRow[];
    try {
      rows = typedAll<DerivedQualityRow>(
        nativeDb.prepare(
          `SELECT id, citation_count, verified, quality_score, source_confidence, memory_tier,
                    ${source.columns}
             FROM main.${table}
             WHERE invalid_at IS NULL AND (citation_count > 0${withFeedback})`,
        ),
      );
    } catch (err) {
      swallowed('quality-recompute.recomputeDerivedQualities', err);
      continue; // table or column missing on an old store: best-effort
    }
    for (const row of rows) {
      const fb = feedback.get(row.id);
      const derived = computeRecomputedQuality(
        {
          baseScore: source.base(row),
          citationCount: row.citation_count ?? 0,
          createdAt: row.created_at,
          verified: row.verified === 1,
          usedInSuccess: fb?.success ?? false,
          usedInFailure: fb?.failure ?? false,
          contradictionPenalties: penalties.get(`${source.node}:${row.id}`) ?? 0,
        },
        nowMs,
      );
      if (row.quality_score !== null && Math.abs(row.quality_score - derived) < 1e-9) continue;
      writes.push({ table, id: row.id, score: derived });
      counted.push({ success: fb?.success ?? false, failure: fb?.failure ?? false });
    }
  }
  result.updated = writeDerivedQualitiesNative(nativeDb, writes, now);
  if (result.updated > 0) {
    result.boosted = counted.filter((c) => c.success).length;
    result.penalized = counted.filter((c) => c.failure).length;
  }
  return result;
}
