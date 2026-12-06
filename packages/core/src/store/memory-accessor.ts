/**
 * Data accessor for brain.db — CRUD operations for decisions, patterns,
 * learnings, and memory links.
 *
 * Wraps drizzle ORM queries over the brain.db singleton. All methods are
 * async (sqlite-proxy) and return typed rows from memory-schema.ts.
 *
 * @epic T5149
 * @task T5128
 */

import type { DatabaseSync } from 'node:sqlite';
import type { OperationExecutionContext } from '@cleocode/contracts/jobs';
import type { SQL } from 'drizzle-orm';
import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm';
import type { NodeSQLiteDatabase } from 'drizzle-orm/node-sqlite';
import { type AutoRowRuleId, autoRowGuard } from '../memory/auto-row-rules.js';
import { memoryEligibilityClause } from '../memory/eligibility.js';
import {
  computeDecisionQuality,
  computeLearningQuality,
  computeObservationQuality,
  computePatternQuality,
  computeRecomputedQuality,
} from '../memory/quality-scoring.js';
import { assertOperationWriteFence } from './background-jobs.js';
import { getBrainDb } from './memory-sqlite.js';
// TWIN COLLAPSE (T12535, slice 1): the sticky→tag junction reads and writes the
// prefixed `brain_sticky_tags`, not the bare `sticky_tags` twin that
// `memory-schema.ts` still declares for the legacy drizzle-brain lineage. The
// two tables are physically identical (columns, PK, FK to `brain_sticky_notes`,
// tag index); `store/twin-collapse.ts` carries the bare rows (and the tag
// removals an older build makes) into the twin at every open, before any read.
import { brainStickyTags } from './schema/cleo-shared/brain.js';
import { jsonbText } from './schema/jsonb.js';
import type {
  BrainAttentionRow,
  BrainConsolidationEventRow,
  BrainDecisionRow,
  BrainLearningRow,
  BrainMemoryLinkRow,
  BrainMemoryTier,
  BrainModulatorInsert,
  BrainModulatorRow,
  BrainObservationRow,
  BrainPageEdgeRow,
  BrainPageNodeRow,
  BrainPatternRow,
  BrainSourceConfidence,
  BrainStickyNoteRow,
  BrainWeightHistoryInsert,
  BrainWeightHistoryRow,
  NewBrainAttentionRow,
  NewBrainDecisionRow,
  NewBrainLearningRow,
  NewBrainMemoryLinkRow,
  NewBrainObservationRow,
  NewBrainPageEdgeRow,
  NewBrainPageNodeRow,
  NewBrainPatternRow,
  NewBrainStickyNoteRow,
} from './schema/memory-schema.js';
import * as brainSchema from './schema/memory-schema.js';
import { assertTwinCollapseWritable } from './twin-collapse.js';
import { typedAll } from './typed-query.js';

/**
 * Upsert computed embeddings into `brain_embeddings` on the given handle,
 * tagged with the model that produced them (T13740).
 *
 * Lives with the brain accessor because it is a raw write on a brain table
 * (gate 28). Callers must be the brain single-writer chokepoint: the `embed` write op's
 * handler (`brain-writer-handlers.ts`, worker or inline under the lease and
 * mutex) and the host's write-time embed, which runs inside the writer.
 *
 * @param nativeDb - The writer's brain handle.
 * @param model - `EmbeddingProvider.model` of the provider that computed the vectors.
 * @param rows - Memory row ids and their vectors.
 * @returns Rows written.
 * @task T13218
 * @task T13740
 */
export function upsertEmbeddingRowsNative(
  nativeDb: DatabaseSync,
  model: string,
  rows: ReadonlyArray<{ id: string; vector: Float32Array }>,
): number {
  // vec0 rejects both UPSERT and REPLACE on its primary key, so a re-embed
  // (model change, edited row) deletes the old vector first.
  const del = nativeDb.prepare('DELETE FROM brain_embeddings WHERE id = ?');
  const ins = nativeDb.prepare(
    'INSERT INTO brain_embeddings (id, embedding, model) VALUES (?, ?, ?)',
  );
  // One transaction per batch: a failure leaves no row deleted but not re-inserted.
  nativeDb.prepare('SAVEPOINT embed_upsert').run();
  let written = 0;
  try {
    for (const row of rows) {
      del.run(row.id);
      ins.run(
        row.id,
        Buffer.from(row.vector.buffer, row.vector.byteOffset, row.vector.byteLength),
        model,
      );
      written++;
    }
    nativeDb.prepare('RELEASE embed_upsert').run();
  } catch (err) {
    nativeDb.prepare('ROLLBACK TO embed_upsert').run();
    nativeDb.prepare('RELEASE embed_upsert').run();
    throw err;
  }
  return written;
}

/** One retired observation and the row that replaces it (T13061). */
export interface ObservationSupersedeLink {
  /** The retired observation; its content is never changed. */
  id: string;
  /** The survivor (dedup) or summary (consolidation) it now points at. */
  survivorId: string;
}

/** The columns a supersede changes on one observation, as they were before it (T13061). */
export interface ObservationSupersedeImage {
  /** Observation id. */
  id: string;
  /** `superseded_by` before the run. */
  supersededBy: string | null;
  /** `invalid_at` before the run. */
  invalidAt: string | null;
  /** `citation_count` before the run. */
  citationCount: number;
  /** `updated_at` before the run. */
  updatedAt: string | null;
}

/** Native row shape of {@link ObservationSupersedeImage}. */
type SupersedeImageRow = {
  id: string;
  superseded_by: string | null;
  invalid_at: string | null;
  citation_count: number;
  updated_at: string | null;
};

/**
 * Read the supersede-relevant columns of listed observations (T13061).
 *
 * @param nativeDb - The project brain handle.
 * @param ids - Observation ids; missing ids are left out.
 * @returns One image per existing row.
 * @example
 * ```ts
 * const before = readObservationSupersedeImages(nativeDb, ['O-1', 'O-2']);
 * ```
 */
export function readObservationSupersedeImages(
  nativeDb: DatabaseSync,
  ids: readonly string[],
): ObservationSupersedeImage[] {
  const read = nativeDb.prepare(
    'SELECT id, superseded_by, invalid_at, citation_count, updated_at FROM main.brain_observations WHERE id = ?',
  );
  const images: ObservationSupersedeImage[] = [];
  for (const id of new Set(ids)) {
    const row = read.get(id) as SupersedeImageRow | undefined;
    if (!row) continue;
    images.push({
      id: row.id,
      supersededBy: row.superseded_by,
      invalidAt: row.invalid_at,
      citationCount: row.citation_count,
      updatedAt: row.updated_at,
    });
  }
  return images;
}

/** Run `body` inside a savepoint: all of it commits, or none of it. */
function inSavepoint<T>(nativeDb: DatabaseSync, name: string, body: () => T): T {
  nativeDb.prepare(`SAVEPOINT ${name}`).run();
  try {
    const result = body();
    nativeDb.prepare(`RELEASE ${name}`).run();
    return result;
  } catch (err) {
    nativeDb.prepare(`ROLLBACK TO ${name}`).run();
    nativeDb.prepare(`RELEASE ${name}`).run();
    throw err;
  }
}

/**
 * Supersede observations in one transaction (T13061): each retired row gains
 * `superseded_by` and `invalid_at`, and its citations move to the survivor.
 * Content columns are never written.
 *
 * A link applies only while both rows are current (no `superseded_by`, no
 * `invalid_at`), so citations move exactly once: a repeated call is a no-op.
 *
 * @param nativeDb - The project brain handle.
 * @param links - Retired rows and their survivors, applied in order.
 * @param at - Timestamp written to `invalid_at` and `updated_at`; rollback matches on it.
 * @returns The links that applied.
 * @example
 * ```ts
 * supersedeObservationsNative(nativeDb, [{ id: 'O-dup', survivorId: 'O-keep' }], at);
 * ```
 */
export function supersedeObservationsNative(
  nativeDb: DatabaseSync,
  links: readonly ObservationSupersedeLink[],
  at: string,
): ObservationSupersedeLink[] {
  const current = nativeDb.prepare(
    'SELECT citation_count FROM main.brain_observations WHERE id = ? AND superseded_by IS NULL AND invalid_at IS NULL',
  );
  const write = nativeDb.prepare(
    'UPDATE main.brain_observations SET superseded_by = ?, invalid_at = ?, citation_count = ?, updated_at = ? WHERE id = ?',
  );
  return inSavepoint(nativeDb, 'observation_supersede', () => {
    const applied: ObservationSupersedeLink[] = [];
    for (const link of links) {
      if (link.id === link.survivorId) continue;
      const retired = current.get(link.id) as { citation_count: number } | undefined;
      const survivor = current.get(link.survivorId) as { citation_count: number } | undefined;
      if (!retired || !survivor) continue;
      write.run(null, null, survivor.citation_count + retired.citation_count, at, link.survivorId);
      write.run(link.survivorId, at, 0, at, link.id);
      applied.push(link);
    }
    return applied;
  });
}

/**
 * Reverse a supersede run (T13061): restore each retired row's pre-run image,
 * take its moved citations back from the survivor, and delete the rows the run
 * created (consolidation summaries). One transaction.
 *
 * A retired row is restored only while it still carries the run's pointer and
 * timestamp, so a repeated rollback changes nothing and a later invalidation
 * is never undone. A survivor keeps citations it gained after the run.
 *
 * @param nativeDb - The project brain handle.
 * @param links - The links the run applied.
 * @param before - Pre-run images of the retired rows and survivors.
 * @param created - Rows the run inserted.
 * @param at - The run's timestamp.
 * @returns Rows restored and rows deleted.
 * @example
 * ```ts
 * restoreObservationSupersedesNative(nativeDb, receipt.applied, receipt.before, receipt.created, receipt.supersededAt);
 * ```
 */
export function restoreObservationSupersedesNative(
  nativeDb: DatabaseSync,
  links: readonly ObservationSupersedeLink[],
  before: readonly ObservationSupersedeImage[],
  created: readonly string[],
  at: string,
): { restored: number; deleted: number } {
  const images = new Map(before.map((image) => [image.id, image]));
  const read = nativeDb.prepare(
    'SELECT id, superseded_by, invalid_at, citation_count, updated_at FROM main.brain_observations WHERE id = ?',
  );
  const write = nativeDb.prepare(
    'UPDATE main.brain_observations SET superseded_by = ?, invalid_at = ?, citation_count = ?, updated_at = ? WHERE id = ?',
  );
  const remove = nativeDb.prepare('DELETE FROM main.brain_observations WHERE id = ?');
  return inSavepoint(nativeDb, 'observation_supersede_restore', () => {
    let restored = 0;
    for (const link of [...links].reverse()) {
      const image = images.get(link.id);
      const row = read.get(link.id) as SupersedeImageRow | undefined;
      if (!image || !row || row.superseded_by !== link.survivorId || row.invalid_at !== at) {
        continue;
      }
      write.run(image.supersededBy, image.invalidAt, image.citationCount, image.updatedAt, link.id);
      restored++;
      const survivor = read.get(link.survivorId) as SupersedeImageRow | undefined;
      if (!survivor) continue;
      const survivorImage = images.get(link.survivorId);
      write.run(
        survivor.superseded_by,
        survivor.invalid_at,
        Math.max(0, survivor.citation_count - image.citationCount),
        survivor.updated_at === at && survivorImage ? survivorImage.updatedAt : survivor.updated_at,
        link.survivorId,
      );
    }
    let deleted = 0;
    for (const id of created) deleted += Number(remove.run(id).changes);
    return { restored, deleted };
  });
}

/** Tables the contradiction detector penalises (T13060). */
export const CONTRADICTION_PENALTY_TABLES = [
  'brain_observations',
  'brain_learnings',
  'brain_patterns',
  'brain_decisions',
] as const;

/** A table the contradiction detector penalises (T13060). */
export type ContradictionPenaltyTable = (typeof CONTRADICTION_PENALTY_TABLES)[number];

/** Provenance of the `contradicts` edges that record a penalised pair (T13060). */
export const CONTRADICTION_EDGE_PROVENANCE = 'consolidation:contradiction';

/**
 * Provenance a rollback gives a penalised pair's edges (T13060): the pair stays
 * recorded, so it is never penalised again, and the edges weigh 0.
 */
export const CONTRADICTION_EDGE_REVERSED_PROVENANCE = 'consolidation:contradiction:reversed';

/**
 * Provenance of the `contradicts` edge that leaves the entry a penalty lowered
 * (T13059). Its twin edge back carries {@link CONTRADICTION_EDGE_PROVENANCE}.
 * The derived quality score counts these edges, so a recompute keeps the
 * penalty; a rollback marks both edges reversed, which drops it.
 */
export const CONTRADICTION_EDGE_PENALISED_PROVENANCE = 'consolidation:contradiction:penalised';

/**
 * One contradiction penalty (T13060): the pair, the entry whose quality was
 * lowered, and its quality before and after. The pair's two `contradicts`
 * edges are the durable record that the penalty applied, so a pair is
 * penalised once.
 */
export interface ContradictionPenalty {
  /** Table both entries live in. */
  table: ContradictionPenaltyTable;
  /** First entry of the pair. */
  entryAId: string;
  /** Second entry of the pair. */
  entryBId: string;
  /** The entry whose quality was lowered (the lower-quality one). */
  contradictedId: string;
  /** Graph node id of entry A. */
  nodeA: string;
  /** Graph node id of entry B. */
  nodeB: string;
  /** `quality_score` before the penalty (null = unset, read as 0.5). */
  qualityBefore: number | null;
  /** `quality_score` after the penalty. */
  qualityAfter: number;
  /** `updated_at` before the penalty. */
  updatedAtBefore: string | null;
}

/**
 * Whether a pair already carries a detector `contradicts` edge in either
 * direction, i.e. its penalty was applied by an earlier run (T13060).
 *
 * @param nativeDb - The project brain handle.
 * @param nodeA - Graph node id of one entry.
 * @param nodeB - Graph node id of the other entry.
 * @returns True when the pair is already recorded.
 * @example
 * ```ts
 * if (!hasContradictionEdgeNative(nativeDb, 'observation:O-1', 'observation:O-2')) { … }
 * ```
 */
export function hasContradictionEdgeNative(
  nativeDb: DatabaseSync,
  nodeA: string,
  nodeB: string,
): boolean {
  const row = nativeDb
    .prepare(
      `SELECT 1 AS hit FROM main.brain_page_edges
       WHERE edge_type = 'contradicts' AND provenance IN (?, ?, ?)
         AND ((from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?))
       LIMIT 1`,
    )
    .get(
      CONTRADICTION_EDGE_PROVENANCE,
      CONTRADICTION_EDGE_PENALISED_PROVENANCE,
      CONTRADICTION_EDGE_REVERSED_PROVENANCE,
      nodeA,
      nodeB,
      nodeB,
      nodeA,
    );
  return row !== undefined;
}

/**
 * Apply planned contradiction penalties in one transaction (T13060): each
 * pair gains its two `contradicts` edges (created at `at`) and the
 * contradicted entry's `quality_score` becomes the planned `qualityAfter`.
 *
 * A pair already recorded by an edge is skipped, so a repeated call applies
 * no further penalty.
 *
 * @sync-side-effect ref.soft-orphans the pair's contradicts edges and the contradicted entry's quality change together in one transaction; the edges reference the pair's memory nodes (T13060)
 *
 * @param nativeDb - The project brain handle.
 * @param penalties - Planned penalties, applied in order.
 * @param at - Timestamp written to the edges and `updated_at`; rollback matches on it.
 * @returns The penalties that applied.
 * @example
 * ```ts
 * const applied = applyContradictionPenaltiesNative(nativeDb, plan, at);
 * ```
 */
export function applyContradictionPenaltiesNative(
  nativeDb: DatabaseSync,
  penalties: readonly ContradictionPenalty[],
  at: string,
): ContradictionPenalty[] {
  const edge = nativeDb.prepare(
    `INSERT INTO main.brain_page_edges (from_id, to_id, edge_type, weight, provenance, created_at)
     VALUES (?, ?, 'contradicts', 0.8, ?, ?)
     ON CONFLICT (from_id, to_id, edge_type) DO NOTHING`,
  );
  return inSavepoint(nativeDb, 'contradiction_penalty', () => {
    const applied: ContradictionPenalty[] = [];
    for (const penalty of penalties) {
      if (!CONTRADICTION_PENALTY_TABLES.includes(penalty.table)) continue;
      if (hasContradictionEdgeNative(nativeDb, penalty.nodeA, penalty.nodeB)) continue;
      // The edge leaving the contradicted entry records who was penalised (T13059).
      const [penalisedNode, otherNode] =
        penalty.contradictedId === penalty.entryAId
          ? [penalty.nodeA, penalty.nodeB]
          : [penalty.nodeB, penalty.nodeA];
      edge.run(penalisedNode, otherNode, CONTRADICTION_EDGE_PENALISED_PROVENANCE, at);
      edge.run(otherNode, penalisedNode, CONTRADICTION_EDGE_PROVENANCE, at);
      nativeDb
        .prepare(`UPDATE main.${penalty.table} SET quality_score = ?, updated_at = ? WHERE id = ?`)
        .run(penalty.qualityAfter, at, penalty.contradictedId);
      applied.push(penalty);
    }
    return applied;
  });
}

/**
 * Reverse contradiction penalties (T13060), last first, in one transaction:
 * the pair's edges created at `at` are kept but marked reversed
 * ({@link CONTRADICTION_EDGE_REVERSED_PROVENANCE}, weight 0), so the pair stays
 * recorded and a later run never penalises it again. Only when they were
 * marked (so a repeated rollback changes nothing) the entry's quality comes back. An entry
 * still at `qualityAfter` gets its exact pre-penalty quality and `updated_at`;
 * one changed since gets the penalty added back, keeping the later change.
 *
 * @sync-side-effect ref.soft-orphans the run's contradicts edges are marked reversed (never deleted) and the entry's quality comes back in one transaction (T13060)
 *
 * @param nativeDb - The project brain handle.
 * @param penalties - The penalties the run planned or applied.
 * @param at - The run's timestamp.
 * @returns Penalties reversed.
 * @example
 * ```ts
 * restoreContradictionPenaltiesNative(nativeDb, receipt.applied, receipt.penalisedAt);
 * ```
 */
export function restoreContradictionPenaltiesNative(
  nativeDb: DatabaseSync,
  penalties: readonly ContradictionPenalty[],
  at: string,
): number {
  const reverseEdge = nativeDb.prepare(
    `UPDATE main.brain_page_edges SET provenance = ?, weight = 0
     WHERE from_id = ? AND to_id = ? AND edge_type = 'contradicts'
       AND provenance IN (?, ?) AND created_at = ?`,
  );
  const reverse = (from: string, to: string): number =>
    Number(
      reverseEdge.run(
        CONTRADICTION_EDGE_REVERSED_PROVENANCE,
        from,
        to,
        CONTRADICTION_EDGE_PROVENANCE,
        CONTRADICTION_EDGE_PENALISED_PROVENANCE,
        at,
      ).changes,
    );
  return inSavepoint(nativeDb, 'contradiction_penalty_restore', () => {
    let restored = 0;
    for (const penalty of [...penalties].reverse()) {
      if (!CONTRADICTION_PENALTY_TABLES.includes(penalty.table)) continue;
      const reversed =
        reverse(penalty.nodeA, penalty.nodeB) + reverse(penalty.nodeB, penalty.nodeA);
      if (reversed === 0) continue;
      const row = nativeDb
        .prepare(`SELECT quality_score FROM main.${penalty.table} WHERE id = ?`)
        .get(penalty.contradictedId) as { quality_score: number | null } | undefined;
      if (!row) continue;
      if (row.quality_score === penalty.qualityAfter) {
        nativeDb
          .prepare(
            `UPDATE main.${penalty.table} SET quality_score = ?, updated_at = ? WHERE id = ?`,
          )
          .run(penalty.qualityBefore, penalty.updatedAtBefore, penalty.contradictedId);
      } else {
        const delta = (penalty.qualityBefore ?? 0.5) - penalty.qualityAfter;
        nativeDb
          .prepare(
            `UPDATE main.${penalty.table}
             SET quality_score = MIN(1.0, MAX(0.0, COALESCE(quality_score, 0.5) + ?)) WHERE id = ?`,
          )
          .run(delta, penalty.contradictedId);
      }
      restored++;
    }
    return restored;
  });
}

/**
 * Delete `brain_embeddings` rows by id, all or none (T13062).
 *
 * Lives with the brain accessor because it is a raw write on a brain table
 * (gate 28). The only caller is the explicit, receipted compaction
 * (`compactInvalidatedMemory`), which writes its receipt first.
 *
 * @param nativeDb - The brain handle.
 * @param ids - Memory row ids whose vectors to delete.
 * @returns Rows deleted.
 * @task T13062
 */
export function deleteEmbeddingRowsNative(nativeDb: DatabaseSync, ids: readonly string[]): number {
  const del = nativeDb.prepare('DELETE FROM brain_embeddings WHERE id = ?');
  return inSavepoint(nativeDb, 'embed_delete', () => {
    let deleted = 0;
    for (const id of ids) deleted += Number(del.run(id).changes);
    return deleted;
  });
}

/** Tables whose live entries carry a derived quality score (T13059). */
export const DERIVED_QUALITY_TABLES = [
  'brain_observations',
  'brain_learnings',
  'brain_decisions',
  'brain_patterns',
] as const;

/** A table whose live entries carry a derived quality score. */
export type DerivedQualityTable = (typeof DERIVED_QUALITY_TABLES)[number];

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
  return brainSchema.BRAIN_SOURCE_CONFIDENCE.find((c) => c === value) ?? 'agent';
}

/** Narrow a stored `memory_tier`; NULL reads as 'medium' (legacy rows, per schema). */
function asMemoryTier(value: string | null): BrainMemoryTier {
  return brainSchema.BRAIN_MEMORY_TIERS.find((t) => t === value) ?? 'medium';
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
 * contradiction penalties ({@link CONTRADICTION_EDGE_PENALISED_PROVENANCE}
 * edges). It never builds on the stored score, so it never ratchets. A row is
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
 * const { updated } = recomputeDerivedQualitiesNative(nativeDb, Date.now());
 * ```
 */
export function recomputeDerivedQualitiesNative(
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
  } catch {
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
  } catch {
    /* graph table unavailable: no contradiction input */
  }

  return inSavepoint(nativeDb, 'derived_quality', () => {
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
      } catch {
        continue; // table or column missing on an old store: best-effort
      }
      const write = nativeDb.prepare(
        `UPDATE main.${table} SET quality_score = ?, updated_at = ? WHERE id = ?`,
      );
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
        write.run(derived, now, row.id);
        result.updated++;
        if (fb?.success) result.boosted++;
        if (fb?.failure) result.penalized++;
      }
    }
    return result;
  });
}

export class BrainDataAccessor {
  constructor(private db: NodeSQLiteDatabase) {}

  // =========================================================================
  // Decisions CRUD
  // =========================================================================

  async addDecision(row: NewBrainDecisionRow): Promise<BrainDecisionRow> {
    await this.db.insert(brainSchema.brainDecisions).values(row);
    const result = await this.db
      .select()
      .from(brainSchema.brainDecisions)
      .where(eq(brainSchema.brainDecisions.id, row.id));
    return result[0]!;
  }

  /**
   * Insert a decision while allocating the next sequential `Dnnn` id
   * **atomically inside the INSERT statement** (T11552).
   *
   * The `id` value is computed by an in-SQL subquery
   * (`MAX(numeric suffix) + 1`) evaluated as part of the same INSERT, so the
   * id read and the row write are a single indivisible operation. Two
   * concurrent callers therefore can never read the same `MAX(id)` and collide
   * on the primary key — unlike a read-then-write in application code, which
   * yields the event loop between the `SELECT MAX(id)` and the `INSERT` and so
   * races (the original defect).
   *
   * Properties:
   * - **Race-free under concurrency** — node:sqlite executes the statement
   *   synchronously and atomically; no JS `await` boundary splits read from write.
   * - **Numeric ordering** — `CAST(substr(id,2) AS INTEGER)` so the sequence
   *   advances correctly past `D999 → D1000` (lexical ordering would regress).
   * - **Legacy-id tolerant** — `GLOB 'D[0-9]*'` restricts the max scan to
   *   canonical `Dnnn` ids, ignoring foreign shapes like `D-abcd`.
   * - **Never silently drops** — uses a real INSERT (not `INSERT OR IGNORE`)
   *   and returns the persisted row.
   *
   * The caller MUST NOT pre-set a meaningful `row.id`; any value present is
   * overridden by the computed id.
   *
   * @param row - The decision row to insert (its `id` field is ignored).
   * @returns The persisted decision row, including the allocated `id`.
   *
   * @task T11552
   */
  async addDecisionWithSequentialId(row: NewBrainDecisionRow): Promise<BrainDecisionRow> {
    const nextId = sql`'D' || printf('%03d', COALESCE((SELECT MAX(CAST(substr(${brainSchema.brainDecisions.id}, 2) AS INTEGER)) FROM ${brainSchema.brainDecisions} WHERE ${brainSchema.brainDecisions.id} GLOB 'D[0-9]*'), 0) + 1)`;
    const inserted = await this.db
      .insert(brainSchema.brainDecisions)
      .values({ ...row, id: nextId })
      .returning();
    return inserted[0]!;
  }

  async getDecision(id: string): Promise<BrainDecisionRow | null> {
    const result = await this.db
      .select()
      .from(brainSchema.brainDecisions)
      .where(eq(brainSchema.brainDecisions.id, id));
    return result[0] ?? null;
  }

  async findDecisions(
    params: {
      type?: (typeof brainSchema.BRAIN_DECISION_TYPES)[number];
      confidence?: (typeof brainSchema.BRAIN_CONFIDENCE_LEVELS)[number];
      outcome?: (typeof brainSchema.BRAIN_OUTCOME_TYPES)[number];
      contextTaskId?: string;
      limit?: number;
      /** Include invalidated and superseded records for historical inspection. */
      includeHistory?: boolean;
      /**
       * T1830: when false (default), AGT-* agent dispatch rows
       * (`decision_category = 'agent_dispatch'`) are excluded from results.
       * Pass true to include all categories.
       */
      includeAgentDispatch?: boolean;
    } = {},
  ): Promise<BrainDecisionRow[]> {
    const conditions: SQL[] = params.includeHistory
      ? []
      : [sql.raw(memoryEligibilityClause('decisions').replace(/^ AND /, ''))];

    if (params.type) {
      conditions.push(eq(brainSchema.brainDecisions.type, params.type));
    }
    if (params.confidence) {
      conditions.push(eq(brainSchema.brainDecisions.confidence, params.confidence));
    }
    if (params.outcome) {
      conditions.push(eq(brainSchema.brainDecisions.outcome, params.outcome));
    }
    if (params.contextTaskId) {
      conditions.push(eq(brainSchema.brainDecisions.contextTaskId, params.contextTaskId));
    }
    // T1830: exclude agent_dispatch rows unless explicitly opted-in
    if (!params.includeAgentDispatch) {
      conditions.push(ne(brainSchema.brainDecisions.decisionCategory, 'agent_dispatch'));
    }

    let query = this.db
      .select()
      .from(brainSchema.brainDecisions)
      .orderBy(desc(brainSchema.brainDecisions.createdAt));

    if (conditions.length > 0) {
      query = query.where(and(...conditions)) as typeof query;
    }

    if (params.limit) {
      query = query.limit(params.limit) as typeof query;
    }

    return query;
  }

  async updateDecision(id: string, updates: Partial<NewBrainDecisionRow>): Promise<void> {
    await this.db
      .update(brainSchema.brainDecisions)
      .set({ ...updates, updatedAt: new Date().toISOString().replace('T', ' ').slice(0, 19) })
      .where(eq(brainSchema.brainDecisions.id, id));
  }

  // =========================================================================
  // Patterns CRUD
  // =========================================================================

  /**
   * Insert and read back a pattern within an optional captured write boundary.
   * @param row - Caller-selected complete pattern row.
   * @param execution - Original lifetime and optional job fence, never renewed.
   * @returns The actual stored row after successful commit.
   * @remarks Scoped insertion and readback share a synchronous transaction. Failure
   * rolls back the transaction; cancellation after commit cannot undo its result.
   * @example
   * ```ts
   * const stored = await accessor.addPattern(row, execution);
   * ```
   */
  async addPattern(
    row: NewBrainPatternRow,
    execution?: OperationExecutionContext,
  ): Promise<BrainPatternRow> {
    if (execution) {
      execution.assertActive();
      return this.db.transaction((tx) => {
        assertOperationWriteFence(tx, execution);
        tx.insert(brainSchema.brainPatterns).values(row).run();
        const stored = tx
          .select()
          .from(brainSchema.brainPatterns)
          .where(eq(brainSchema.brainPatterns.id, row.id))
          .get();
        if (!stored) throw new Error('Inserted pattern could not be read back');
        return stored;
      });
    }
    await this.db.insert(brainSchema.brainPatterns).values(row);
    const result = await this.db
      .select()
      .from(brainSchema.brainPatterns)
      .where(eq(brainSchema.brainPatterns.id, row.id));
    return result[0]!;
  }

  async getPattern(id: string): Promise<BrainPatternRow | null> {
    const result = await this.db
      .select()
      .from(brainSchema.brainPatterns)
      .where(eq(brainSchema.brainPatterns.id, id));
    return result[0] ?? null;
  }

  async findPatterns(
    params: {
      type?: (typeof brainSchema.BRAIN_PATTERN_TYPES)[number];
      impact?: (typeof brainSchema.BRAIN_IMPACT_LEVELS)[number];
      minFrequency?: number;
      limit?: number;
      /** Include invalidated and superseded records for historical inspection. */
      includeHistory?: boolean;
    } = {},
  ): Promise<BrainPatternRow[]> {
    const conditions: SQL[] = params.includeHistory
      ? []
      : [sql.raw(memoryEligibilityClause('patterns').replace(/^ AND /, ''))];

    if (params.type) {
      conditions.push(eq(brainSchema.brainPatterns.type, params.type));
    }
    if (params.impact) {
      conditions.push(eq(brainSchema.brainPatterns.impact, params.impact));
    }
    if (params.minFrequency !== undefined) {
      conditions.push(gte(brainSchema.brainPatterns.frequency, params.minFrequency));
    }

    let query = this.db
      .select()
      .from(brainSchema.brainPatterns)
      .orderBy(desc(brainSchema.brainPatterns.frequency));

    if (conditions.length > 0) {
      query = query.where(and(...conditions)) as typeof query;
    }

    if (params.limit) {
      query = query.limit(params.limit) as typeof query;
    }

    return query;
  }

  /**
   * Update a pattern within an optional original operation lifetime.
   * @param id - Existing pattern identity.
   * @param updates - Requested row fields.
   * @param execution - Captured deadline, cancellation and optional job fence.
   * @returns Completion of the committed update, or an explicit failure.
   * @remarks Scoped writes check cancellation and the persisted job fence immediately
   * before synchronous SQL. No timer can preempt a committed synchronous statement.
   * @example
   * ```ts
   * await accessor.updatePattern(id, { frequency: 2 }, execution);
   * ```
   */
  async updatePattern(
    id: string,
    updates: Partial<NewBrainPatternRow>,
    execution?: OperationExecutionContext,
  ): Promise<void> {
    if (execution) {
      execution.assertActive();
      this.db.transaction((tx) => {
        assertOperationWriteFence(tx, execution);
        const result = tx
          .update(brainSchema.brainPatterns)
          .set({ ...updates, updatedAt: new Date().toISOString().replace('T', ' ').slice(0, 19) })
          .where(eq(brainSchema.brainPatterns.id, id))
          .run();
        if (Number(result.changes) !== 1) throw new Error('Pattern update target is unavailable');
      });
      return;
    }
    await this.db
      .update(brainSchema.brainPatterns)
      .set({ ...updates, updatedAt: new Date().toISOString().replace('T', ' ').slice(0, 19) })
      .where(eq(brainSchema.brainPatterns.id, id));
  }

  // =========================================================================
  // Learnings CRUD
  // =========================================================================

  async addLearning(row: NewBrainLearningRow): Promise<BrainLearningRow> {
    await this.db.insert(brainSchema.brainLearnings).values(row);
    const result = await this.db
      .select()
      .from(brainSchema.brainLearnings)
      .where(eq(brainSchema.brainLearnings.id, row.id));
    return result[0]!;
  }

  async getLearning(id: string): Promise<BrainLearningRow | null> {
    const result = await this.db
      .select()
      .from(brainSchema.brainLearnings)
      .where(eq(brainSchema.brainLearnings.id, id));
    return result[0] ?? null;
  }

  async findLearnings(
    params: {
      minConfidence?: number;
      actionable?: boolean;
      limit?: number;
      includeHistory?: boolean;
    } = {},
  ): Promise<BrainLearningRow[]> {
    const conditions: SQL[] = params.includeHistory
      ? []
      : [sql.raw(memoryEligibilityClause('learnings').replace(/^ AND /, ''))];

    if (params.minConfidence !== undefined) {
      conditions.push(gte(brainSchema.brainLearnings.confidence, params.minConfidence));
    }
    if (params.actionable !== undefined) {
      conditions.push(eq(brainSchema.brainLearnings.actionable, params.actionable));
    }

    let query = this.db
      .select()
      .from(brainSchema.brainLearnings)
      .orderBy(desc(brainSchema.brainLearnings.confidence));

    if (conditions.length > 0) {
      query = query.where(and(...conditions)) as typeof query;
    }

    if (params.limit) {
      query = query.limit(params.limit) as typeof query;
    }

    return query;
  }

  async updateLearning(id: string, updates: Partial<NewBrainLearningRow>): Promise<void> {
    await this.db
      .update(brainSchema.brainLearnings)
      .set({ ...updates, updatedAt: new Date().toISOString().replace('T', ' ').slice(0, 19) })
      .where(eq(brainSchema.brainLearnings.id, id));
  }

  // =========================================================================
  // Observations CRUD
  // =========================================================================

  /**
   * Insert and read back one observation with an optional guarded synchronous boundary.
   * @param row - Complete observation payload, including its caller-selected identity.
   * @param execution - Captured lifetime checked immediately before SQL execution.
   * @returns The actual stored row after insertion or an exact fenced replay.
   * @throws Error if cancellation, an existing native transaction, or SQL prevents insertion.
   * @remarks Scoped writes use one synchronous transaction and cannot join an unrelated
   * native transaction. Cancellation during admitted synchronous SQL cannot preempt it;
   * its committed row remains the result. Fenced replay checks all supplied fields
   * except the new attempt timestamp and preserves the original stored timestamp.
   * Conflicting or retracted rows are never overwritten. Legacy callers retain their async path.
   * @example
   * ```ts
   * const stored = await accessor.addObservation(row, execution);
   * ```
   */
  async addObservation(
    row: NewBrainObservationRow,
    execution?: OperationExecutionContext,
  ): Promise<BrainObservationRow> {
    if (execution) {
      execution.assertActive();
      return this.db.transaction((tx) => {
        assertOperationWriteFence(tx, execution);
        if (execution.writeFence) {
          const previous = tx
            .select()
            .from(brainSchema.brainObservations)
            .where(eq(brainSchema.brainObservations.id, row.id))
            .get();
          if (previous) {
            if (previous.invalidAt !== null || previous.expiredAt !== null) {
              throw new Error('Observation replay conflicts with a retracted record');
            }
            for (const key of Object.keys(row) as (keyof NewBrainObservationRow)[]) {
              // The first durable insertion owns its creation timestamp. A retry
              // cannot replace it with the later attempt's clock.
              if (key !== 'createdAt' && row[key] !== undefined && previous[key] !== row[key]) {
                throw new Error(`Observation replay conflicts with stored ${key}`);
              }
            }
            return previous;
          }
        }
        tx.insert(brainSchema.brainObservations).values(row).run();
        const stored = tx
          .select()
          .from(brainSchema.brainObservations)
          .where(eq(brainSchema.brainObservations.id, row.id))
          .get();
        if (!stored) throw new Error('Inserted observation could not be read back');
        return stored;
      });
    }
    await this.db.insert(brainSchema.brainObservations).values(row);
    const result = await this.db
      .select()
      .from(brainSchema.brainObservations)
      .where(eq(brainSchema.brainObservations.id, row.id));
    return result[0]!;
  }

  async getObservation(id: string): Promise<BrainObservationRow | null> {
    const result = await this.db
      .select()
      .from(brainSchema.brainObservations)
      .where(eq(brainSchema.brainObservations.id, id));
    return result[0] ?? null;
  }

  async findObservations(
    params: {
      type?: (typeof brainSchema.BRAIN_OBSERVATION_TYPES)[number];
      project?: string;
      sourceType?: (typeof brainSchema.BRAIN_OBSERVATION_SOURCE_TYPES)[number];
      sourceSessionId?: string;
      /** T417: filter by agent provenance name (Wave 8 mental models). */
      agent?: string;
      limit?: number;
      /** Include invalidated and superseded records for historical inspection. */
      includeHistory?: boolean;
    } = {},
  ): Promise<BrainObservationRow[]> {
    const conditions: SQL[] = params.includeHistory
      ? []
      : [sql.raw(memoryEligibilityClause('observations').replace(/^ AND /, ''))];

    if (params.type) {
      conditions.push(eq(brainSchema.brainObservations.type, params.type));
    }
    if (params.project) {
      conditions.push(eq(brainSchema.brainObservations.project, params.project));
    }
    if (params.sourceType) {
      conditions.push(eq(brainSchema.brainObservations.sourceType, params.sourceType));
    }
    if (params.sourceSessionId) {
      conditions.push(eq(brainSchema.brainObservations.sourceSessionId, params.sourceSessionId));
    }
    if (params.agent) {
      conditions.push(eq(brainSchema.brainObservations.agent, params.agent));
    }

    let query = this.db
      .select()
      .from(brainSchema.brainObservations)
      .orderBy(desc(brainSchema.brainObservations.createdAt));

    if (conditions.length > 0) {
      query = query.where(and(...conditions)) as typeof query;
    }

    if (params.limit) {
      query = query.limit(params.limit) as typeof query;
    }

    return query;
  }

  async updateObservation(id: string, updates: Partial<NewBrainObservationRow>): Promise<void> {
    await this.db
      .update(brainSchema.brainObservations)
      .set({ ...updates, updatedAt: new Date().toISOString().replace('T', ' ').slice(0, 19) })
      .where(eq(brainSchema.brainObservations.id, id));
  }

  /**
   * Set or clear `invalid_at` on listed rows of one memory table, changing only
   * rows whose current `invalid_at` equals `expected` (T13951 auto-row
   * quarantine). Nothing else on the row is written.
   *
   * @param table - `patterns` or `observations`.
   * @param ids - Row ids, written in one transaction.
   * @param invalidAt - New value: the quarantine timestamp, or `null` to restore.
   * @param expected - Required current value: `null` to quarantine, the timestamp to restore.
   * @param guardRules - Optional auto-row rule ids; a row must still match one of them,
   *   current and unverified, in the same statement (a row that stopped matching is skipped).
   * @returns Ids of the rows that changed.
   * @example
   * ```ts
   * await accessor.setInvalidAtWhere('patterns', ['P-1'], quarantinedAt, null);
   * ```
   */
  async setInvalidAtWhere(
    table: 'patterns' | 'observations',
    ids: readonly string[],
    invalidAt: string | null,
    expected: string | null,
    guardRules?: readonly AutoRowRuleId[],
  ): Promise<string[]> {
    if (ids.length === 0) return [];
    const guard = guardRules ? sql.raw(`(${autoRowGuard(table, guardRules)})`) : undefined;
    const target = table === 'patterns' ? brainSchema.brainPatterns : brainSchema.brainObservations;
    const current = expected === null ? isNull(target.invalidAt) : eq(target.invalidAt, expected);
    return this.db.transaction((tx) =>
      tx
        .update(target)
        .set({ invalidAt })
        .where(and(inArray(target.id, [...ids]), current, guard))
        .returning({ id: target.id })
        .all()
        .map((row) => row.id),
    );
  }

  // =========================================================================
  // Memory Links CRUD
  // =========================================================================

  async addLink(row: NewBrainMemoryLinkRow): Promise<void> {
    await this.db.insert(brainSchema.brainMemoryLinks).values(row);
  }

  async getLinksForMemory(
    memoryType: (typeof brainSchema.BRAIN_MEMORY_TYPES)[number],
    memoryId: string,
  ): Promise<BrainMemoryLinkRow[]> {
    return this.db
      .select()
      .from(brainSchema.brainMemoryLinks)
      .where(
        and(
          eq(brainSchema.brainMemoryLinks.memoryType, memoryType),
          eq(brainSchema.brainMemoryLinks.memoryId, memoryId),
        ),
      )
      .orderBy(asc(brainSchema.brainMemoryLinks.createdAt));
  }

  async getLinksForTask(taskId: string): Promise<BrainMemoryLinkRow[]> {
    return this.db
      .select()
      .from(brainSchema.brainMemoryLinks)
      .where(eq(brainSchema.brainMemoryLinks.taskId, taskId))
      .orderBy(asc(brainSchema.brainMemoryLinks.createdAt));
  }

  async removeLink(
    memoryType: (typeof brainSchema.BRAIN_MEMORY_TYPES)[number],
    memoryId: string,
    taskId: string,
    linkType: (typeof brainSchema.BRAIN_LINK_TYPES)[number],
  ): Promise<void> {
    await this.db
      .delete(brainSchema.brainMemoryLinks)
      .where(
        and(
          eq(brainSchema.brainMemoryLinks.memoryType, memoryType),
          eq(brainSchema.brainMemoryLinks.memoryId, memoryId),
          eq(brainSchema.brainMemoryLinks.taskId, taskId),
          eq(brainSchema.brainMemoryLinks.linkType, linkType),
        ),
      );
  }

  // =========================================================================
  // Sticky Notes CRUD
  // =========================================================================

  /**
   * Parse a `tags_json` text column into a deduplicated string-array.
   *
   * Used to keep the {@link brainStickyTags} junction in sync with the
   * legacy whole-array column. Invalid / non-array JSON yields an empty list.
   */
  private static parseStickyTags(tagsJson: string | null | undefined): string[] {
    if (!tagsJson) return [];
    try {
      const parsed: unknown = JSON.parse(tagsJson);
      if (!Array.isArray(parsed)) return [];
      const seen = new Set<string>();
      for (const t of parsed) {
        if (typeof t === 'string' && t.length > 0) seen.add(t);
      }
      return [...seen];
    } catch {
      return [];
    }
  }

  /**
   * Replace the junction rows for one sticky so they exactly mirror its tags.
   *
   * Delete-then-insert keeps `brain_sticky_tags` authoritative without RMW races:
   * the prior tag set is dropped and the supplied set re-inserted. Called on
   * every sticky create/update (T11355).
   *
   * @param stickyId - The owning sticky note id.
   * @param tags - The full tag set the junction should reflect.
   */
  private async syncStickyTags(stickyId: string, tags: string[]): Promise<void> {
    await this.db.delete(brainStickyTags).where(eq(brainStickyTags.stickyId, stickyId));
    if (tags.length === 0) return;
    await this.db.insert(brainStickyTags).values(tags.map((tag) => ({ stickyId, tag })));
  }

  /**
   * Refuse a sticky write before its first statement while the store is
   * degraded by a failed twin collapse (T12535): no note row without its tags.
   */
  private assertStickyWritable(): void {
    assertTwinCollapseWritable(this.db, 'sticky_tags');
  }

  async addStickyNote(row: NewBrainStickyNoteRow): Promise<BrainStickyNoteRow> {
    this.assertStickyWritable();
    await this.db.insert(brainSchema.brainStickyNotes).values(row);
    await this.syncStickyTags(row.id, BrainDataAccessor.parseStickyTags(row.tagsJson));
    const result = await this.db
      .select()
      .from(brainSchema.brainStickyNotes)
      .where(eq(brainSchema.brainStickyNotes.id, row.id));
    return result[0]!;
  }

  async getStickyNote(id: string): Promise<BrainStickyNoteRow | null> {
    const result = await this.db
      .select()
      .from(brainSchema.brainStickyNotes)
      .where(eq(brainSchema.brainStickyNotes.id, id));
    return result[0] ?? null;
  }

  /**
   * Find sticky notes with optional column filters and an index-backed,
   * SQL-side tag filter via the {@link brainStickyTags} junction.
   *
   * When `tags` is supplied the query keeps only notes that contain ALL of the
   * requested tags (membership runs through a junction subquery, never a
   * load-all-then-JS-filter). The `limit` is applied at the SQL layer in every
   * case — including with a tag filter — so callers never over-fetch.
   *
   * @param params - Status/color/priority equality filters, an all-of `tags`
   *   membership filter, and an optional row `limit`.
   * @returns Matching sticky-note rows, newest first.
   */
  async findStickyNotes(
    params: {
      status?: (typeof brainSchema.BRAIN_STICKY_STATUSES)[number];
      color?: (typeof brainSchema.BRAIN_STICKY_COLORS)[number];
      priority?: (typeof brainSchema.BRAIN_STICKY_PRIORITIES)[number];
      tags?: string[];
      limit?: number;
    } = {},
  ): Promise<BrainStickyNoteRow[]> {
    const conditions: SQL[] = [];

    if (params.status) {
      conditions.push(eq(brainSchema.brainStickyNotes.status, params.status));
    }
    if (params.color) {
      conditions.push(eq(brainSchema.brainStickyNotes.color, params.color));
    }
    if (params.priority) {
      conditions.push(eq(brainSchema.brainStickyNotes.priority, params.priority));
    }

    // SQL-side tag membership: notes whose junction rows cover every requested
    // tag. GROUP BY + HAVING COUNT(DISTINCT tag) = N implements "contains ALL".
    if (params.tags && params.tags.length > 0) {
      const wantedTags = [...new Set(params.tags)];
      const matchingIds = this.db
        .select({ stickyId: brainStickyTags.stickyId })
        .from(brainStickyTags)
        .where(inArray(brainStickyTags.tag, wantedTags))
        .groupBy(brainStickyTags.stickyId)
        .having(sql`count(distinct ${brainStickyTags.tag}) = ${wantedTags.length}`);
      conditions.push(inArray(brainSchema.brainStickyNotes.id, matchingIds));
    }

    let query = this.db
      .select()
      .from(brainSchema.brainStickyNotes)
      .orderBy(desc(brainSchema.brainStickyNotes.createdAt));

    if (conditions.length > 0) {
      query = query.where(and(...conditions)) as typeof query;
    }

    if (params.limit) {
      query = query.limit(params.limit) as typeof query;
    }

    return query;
  }

  async updateStickyNote(id: string, updates: Partial<NewBrainStickyNoteRow>): Promise<void> {
    this.assertStickyWritable();
    await this.db
      .update(brainSchema.brainStickyNotes)
      .set({ ...updates, updatedAt: new Date().toISOString().replace('T', ' ').slice(0, 19) })
      .where(eq(brainSchema.brainStickyNotes.id, id));
    // Keep the junction in sync when tags_json changes.
    if (updates.tagsJson !== undefined) {
      await this.syncStickyTags(id, BrainDataAccessor.parseStickyTags(updates.tagsJson));
    }
  }

  async deleteStickyNote(id: string): Promise<void> {
    this.assertStickyWritable();
    // ON DELETE CASCADE removes junction rows, but PRAGMA foreign_keys may be
    // off on some handles — delete explicitly to guarantee no orphans.
    await this.db.delete(brainStickyTags).where(eq(brainStickyTags.stickyId, id));
    await this.db
      .delete(brainSchema.brainStickyNotes)
      .where(eq(brainSchema.brainStickyNotes.id, id));
  }

  // =========================================================================
  // Attention CRUD (T11372 · Epic T11288 — Tier-2 working memory)
  // =========================================================================

  /**
   * Insert one attention (jot) row.
   *
   * Row-per-item: each jot is its own row so it decays and scopes
   * independently. `tags` is a JSONB BLOB written via the {@link jsonb} helper
   * (`toDriver` wraps in `jsonb()`), never serialized TEXT. Reads MUST use
   * `json_each` / `json(col)` — never the raw BLOB.
   *
   * @param row - New attention row (scope already resolved by the caller).
   * @returns The persisted row (tags read back via `json(col)` to satisfy the
   *   JSONB read rule).
   * @task T11372
   */
  async addAttention(row: NewBrainAttentionRow): Promise<BrainAttentionRow> {
    await this.db.insert(brainSchema.brainAttention).values(row);
    return this.getAttention(row.id) as Promise<BrainAttentionRow>;
  }

  /**
   * Fetch one attention row by id, reading `tags` whole-value via `json(col)`.
   *
   * A plain `select()` of the JSONB column would hit the {@link jsonb}
   * `fromDriver` guard and throw, so `tags` is projected with `jsonbText`.
   *
   * @param id - Attention item id.
   * @returns The row, or `null` when absent.
   * @task T11372
   */
  async getAttention(id: string): Promise<BrainAttentionRow | null> {
    const rows = await this.selectAttention(eq(brainSchema.brainAttention.id, id));
    return rows[0] ?? null;
  }

  /**
   * List attention items for a scope set, applying live-item + tag filters
   * entirely in SQL (never load-all-then-JS-filter).
   *
   * Scope filtering is by exact `(scope_kind, scope_id)` pairs — the visible
   * scope chain the caller resolved (narrowest → broader ancestors). Because
   * visibility is the scope key, items outside the chain are never read, so
   * cross-agent leakage is impossible by construction.
   *
   * Tag filtering uses `json_each(tags)` membership ("contains ALL" requested
   * tags) — a GROUP BY + HAVING COUNT(DISTINCT) subquery, exactly mirroring the
   * index-backed sticky-tags pattern but over the JSONB column directly.
   *
   * The default (`openOnly`, the common path) excludes items that are
   * `consolidated`/`discarded`, past `expires_at`, or below `decayThreshold`.
   *
   * @param params - Scope chain, optional tag filter, liveness controls, limit.
   * @returns Matching rows, newest first, `tags` read via `json(col)`.
   * @task T11372
   */
  async findAttention(params: {
    /** Visible scope chain as `(kind, id)` pairs. Empty ⇒ no scope restriction. */
    scopes?: Array<{
      kind: (typeof brainSchema.BRAIN_ATTENTION_SCOPE_KINDS)[number];
      id: string;
    }>;
    /** "Contains ALL" tag membership filter via `json_each`. */
    tags?: string[];
    /** When true (default) only live `open` items are returned. */
    openOnly?: boolean;
    /** Decay floor; items with `decay_score < threshold` are excluded. */
    decayThreshold?: number;
    /** Reference time (unix ms) for the TTL predicate. Defaults to `Date.now()`. */
    now?: number;
    /** Max rows (SQL LIMIT — applied even with a tag filter). */
    limit?: number;
  }): Promise<BrainAttentionRow[]> {
    const conditions: SQL[] = [];
    const t = brainSchema.brainAttention;

    // Scope chain — exact (kind, id) membership. This is the leakage boundary.
    if (params.scopes && params.scopes.length > 0) {
      const scopeClauses = params.scopes.map((s) =>
        and(eq(t.scopeKind, s.kind), eq(t.scopeId, s.id)),
      );
      const combined = scopeClauses.length === 1 ? scopeClauses[0] : or(...scopeClauses);
      if (combined) conditions.push(combined);
    }

    // Liveness: open status + TTL not past + decay above threshold.
    if (params.openOnly !== false) {
      conditions.push(eq(t.status, 'open'));
      const nowMs = params.now ?? Date.now();
      // expires_at IS NULL OR expires_at > now
      const ttl = or(isNull(t.expiresAt), gt(t.expiresAt, nowMs));
      if (ttl) conditions.push(ttl);
      if (typeof params.decayThreshold === 'number') {
        // decay_score IS NULL OR decay_score >= threshold
        const decay = or(isNull(t.decayScore), gte(t.decayScore, params.decayThreshold));
        if (decay) conditions.push(decay);
      }
    }

    // Tag membership via json_each — contains ALL requested tags.
    if (params.tags && params.tags.length > 0) {
      const wanted = [...new Set(params.tags)];
      const matchingIds = this.db
        .select({ id: sql<string>`a.id` })
        .from(sql`${t} AS a, json_each(a.tags) AS je`)
        .where(inArray(sql`je.value`, wanted))
        .groupBy(sql`a.id`)
        .having(sql`count(distinct je.value) = ${wanted.length}`);
      conditions.push(inArray(t.id, matchingIds));
    }

    const where = conditions.length > 0 ? and(...conditions) : undefined;
    return this.selectAttention(where, params.limit);
  }

  /**
   * Sweep expired / decayed open items to `status = 'discarded'`.
   *
   * Idempotent: only flips rows that are currently `open` AND past
   * `expires_at` (or, when `decayThreshold` is given, below the floor). Returns
   * the number of rows discarded so callers can log the sweep.
   *
   * @param params - Reference time + optional decay floor.
   * @returns Count of rows transitioned to `discarded`.
   * @task T11372
   */
  async expireAttention(params: { now?: number; decayThreshold?: number } = {}): Promise<number> {
    const t = brainSchema.brainAttention;
    const nowMs = params.now ?? Date.now();
    const expiredByTtl = and(eq(t.status, 'open'), lt(t.expiresAt, nowMs));
    const clauses: SQL[] = [];
    if (expiredByTtl) clauses.push(expiredByTtl);
    if (typeof params.decayThreshold === 'number') {
      const decayed = and(eq(t.status, 'open'), lt(t.decayScore, params.decayThreshold));
      if (decayed) clauses.push(decayed);
    }
    const where = clauses.length === 1 ? clauses[0] : or(...clauses);
    // Count first so we can report without a RETURNING dependency.
    const before = await this.db
      .select({ id: t.id })
      .from(t)
      .where(where ?? sql`0`);
    if (before.length === 0) return 0;
    await this.db
      .update(t)
      .set({ status: 'discarded' })
      .where(where ?? sql`0`);
    return before.length;
  }

  /**
   * Set the lifecycle status of one attention item (e.g. `consolidated`).
   *
   * @param id - Attention item id.
   * @param status - New status.
   * @task T11372
   */
  async setAttentionStatus(
    id: string,
    status: (typeof brainSchema.BRAIN_ATTENTION_STATUSES)[number],
  ): Promise<void> {
    await this.db
      .update(brainSchema.brainAttention)
      .set({ status })
      .where(eq(brainSchema.brainAttention.id, id));
  }

  /**
   * Shared SELECT that projects `tags` whole-value via `json(col)` so the
   * JSONB `fromDriver` guard is never hit. Newest-first ordering.
   *
   * @internal
   */
  private async selectAttention(
    where: SQL | undefined,
    limit?: number,
  ): Promise<BrainAttentionRow[]> {
    const t = brainSchema.brainAttention;
    // Explicit projection: every JSONB-safe column plus `tags` read whole-value
    // via json(col) (jsonbText). The selected shape is field-identical to
    // BrainAttentionRow, so the awaited rows satisfy the declared return type
    // without an `as unknown as` cast — each field is typed by its column.
    let query = this.db
      .select({
        id: t.id,
        content: t.content,
        sessionId: t.sessionId,
        agentId: t.agentId,
        scopeKind: t.scopeKind,
        scopeId: t.scopeId,
        // Whole-value JSONB read — emits canonical TEXT, parsed to string[].
        // Wrap the column in `sql` so the jsonbText helper receives an SQL
        // expression (its param type is SQL | SQL.Aliased, not a column).
        tags: jsonbText<string[]>(sql`${t.tags}`),
        createdAt: t.createdAt,
        expiresAt: t.expiresAt,
        decayScore: t.decayScore,
        status: t.status,
      })
      .from(t)
      .orderBy(desc(t.createdAt));
    if (where) query = query.where(where) as typeof query;
    if (limit) query = query.limit(limit) as typeof query;
    const rows = await query;
    return rows.map(
      (r): BrainAttentionRow => ({
        id: r.id,
        content: r.content,
        sessionId: r.sessionId,
        agentId: r.agentId,
        scopeKind: r.scopeKind,
        scopeId: r.scopeId,
        tags: r.tags,
        createdAt: r.createdAt,
        expiresAt: r.expiresAt,
        decayScore: r.decayScore,
        status: r.status,
      }),
    );
  }

  // =========================================================================
  // PageIndex Node CRUD (T5383)
  // =========================================================================

  async addPageNode(node: NewBrainPageNodeRow): Promise<BrainPageNodeRow> {
    await this.db.insert(brainSchema.brainPageNodes).values(node);
    const result = await this.db
      .select()
      .from(brainSchema.brainPageNodes)
      .where(eq(brainSchema.brainPageNodes.id, node.id));
    return result[0]!;
  }

  async getPageNode(id: string): Promise<BrainPageNodeRow | null> {
    const result = await this.db
      .select()
      .from(brainSchema.brainPageNodes)
      .where(eq(brainSchema.brainPageNodes.id, id));
    return result[0] ?? null;
  }

  async findPageNodes(
    params: {
      nodeType?: (typeof brainSchema.BRAIN_NODE_TYPES)[number];
      minQualityScore?: number;
      limit?: number;
    } = {},
  ): Promise<BrainPageNodeRow[]> {
    const conditions: SQL[] = [];

    if (params.nodeType) {
      conditions.push(eq(brainSchema.brainPageNodes.nodeType, params.nodeType));
    }
    if (params.minQualityScore !== undefined) {
      conditions.push(gte(brainSchema.brainPageNodes.qualityScore, params.minQualityScore));
    }

    let query = this.db
      .select()
      .from(brainSchema.brainPageNodes)
      .orderBy(desc(brainSchema.brainPageNodes.lastActivityAt));

    if (conditions.length > 0) {
      query = query.where(and(...conditions)) as typeof query;
    }

    if (params.limit) {
      query = query.limit(params.limit) as typeof query;
    }

    return query;
  }

  async updatePageNode(id: string, updates: Partial<NewBrainPageNodeRow>): Promise<void> {
    await this.db
      .update(brainSchema.brainPageNodes)
      .set({ ...updates, updatedAt: new Date().toISOString().replace('T', ' ').slice(0, 19) })
      .where(eq(brainSchema.brainPageNodes.id, id));
  }

  async removePageNode(id: string): Promise<void> {
    // Remove associated edges first (both directions)
    await this.db
      .delete(brainSchema.brainPageEdges)
      .where(
        or(eq(brainSchema.brainPageEdges.fromId, id), eq(brainSchema.brainPageEdges.toId, id)),
      );
    // Remove the node
    await this.db.delete(brainSchema.brainPageNodes).where(eq(brainSchema.brainPageNodes.id, id));
  }

  // =========================================================================
  // PageIndex Edge CRUD (T5383)
  // =========================================================================

  async addPageEdge(edge: NewBrainPageEdgeRow): Promise<BrainPageEdgeRow> {
    await this.db.insert(brainSchema.brainPageEdges).values(edge);
    const result = await this.db
      .select()
      .from(brainSchema.brainPageEdges)
      .where(
        and(
          eq(brainSchema.brainPageEdges.fromId, edge.fromId),
          eq(brainSchema.brainPageEdges.toId, edge.toId),
          eq(brainSchema.brainPageEdges.edgeType, edge.edgeType),
        ),
      );
    return result[0]!;
  }

  async findPageEdges(
    params: {
      edgeType?: (typeof brainSchema.BRAIN_EDGE_TYPES)[number];
      provenance?: string;
      limit?: number;
    } = {},
  ): Promise<BrainPageEdgeRow[]> {
    const conditions: SQL[] = [];

    if (params.edgeType) {
      conditions.push(eq(brainSchema.brainPageEdges.edgeType, params.edgeType));
    }
    if (params.provenance) {
      conditions.push(eq(brainSchema.brainPageEdges.provenance, params.provenance));
    }

    let query = this.db
      .select()
      .from(brainSchema.brainPageEdges)
      .orderBy(desc(brainSchema.brainPageEdges.createdAt));

    if (conditions.length > 0) {
      query = query.where(and(...conditions)) as typeof query;
    }

    if (params.limit) {
      query = query.limit(params.limit) as typeof query;
    }

    return query;
  }

  async getPageEdges(
    nodeId: string,
    direction: 'in' | 'out' | 'both' = 'both',
  ): Promise<BrainPageEdgeRow[]> {
    if (direction === 'out') {
      return this.db
        .select()
        .from(brainSchema.brainPageEdges)
        .where(eq(brainSchema.brainPageEdges.fromId, nodeId))
        .orderBy(asc(brainSchema.brainPageEdges.createdAt));
    }
    if (direction === 'in') {
      return this.db
        .select()
        .from(brainSchema.brainPageEdges)
        .where(eq(brainSchema.brainPageEdges.toId, nodeId))
        .orderBy(asc(brainSchema.brainPageEdges.createdAt));
    }
    // both
    return this.db
      .select()
      .from(brainSchema.brainPageEdges)
      .where(
        or(
          eq(brainSchema.brainPageEdges.fromId, nodeId),
          eq(brainSchema.brainPageEdges.toId, nodeId),
        ),
      )
      .orderBy(asc(brainSchema.brainPageEdges.createdAt));
  }

  async getNeighbors(
    nodeId: string,
    edgeType?: (typeof brainSchema.BRAIN_EDGE_TYPES)[number],
  ): Promise<BrainPageNodeRow[]> {
    // Get edges from this node
    const conditions: SQL[] = [eq(brainSchema.brainPageEdges.fromId, nodeId)];
    if (edgeType) {
      conditions.push(eq(brainSchema.brainPageEdges.edgeType, edgeType));
    }

    const edges = await this.db
      .select()
      .from(brainSchema.brainPageEdges)
      .where(and(...conditions));

    if (edges.length === 0) return [];

    const neighborIds = edges.map((e) => e.toId);
    const nodes: BrainPageNodeRow[] = [];
    for (const nid of neighborIds) {
      const node = await this.getPageNode(nid);
      if (node) nodes.push(node);
    }
    return nodes;
  }

  async removePageEdge(
    fromId: string,
    toId: string,
    edgeType: (typeof brainSchema.BRAIN_EDGE_TYPES)[number],
  ): Promise<void> {
    await this.db
      .delete(brainSchema.brainPageEdges)
      .where(
        and(
          eq(brainSchema.brainPageEdges.fromId, fromId),
          eq(brainSchema.brainPageEdges.toId, toId),
          eq(brainSchema.brainPageEdges.edgeType, edgeType),
        ),
      );
  }
}

/**
 * Factory: get a BrainDataAccessor backed by the brain.db singleton.
 */
export async function getBrainAccessor(cwd?: string): Promise<BrainDataAccessor> {
  const db = await getBrainDb(cwd);
  return new BrainDataAccessor(db);
}

// ============================================================================
// GLOBAL (MAIN BRAIN) WRITERS (T13720)
//
// Raw SQL rather than BrainDataAccessor: the global store's brain tables carry
// the consolidated column set only (no drizzle-brain `expired_at` / `network`),
// and drizzle names every schema column in an INSERT.
// ============================================================================

/** The columns a main-brain observation is written with. */
export interface GlobalObservationInsert {
  id: string;
  type: string;
  title: string;
  narrative: string;
  contentHash: string;
  sourceType: string;
  agent: string | null;
  sourceConfidence: string;
  verified: boolean;
  qualityScore: number;
  createdAt: string;
}

/** The columns a main-brain decision is written with (its id is allocated in SQL). */
export interface GlobalDecisionInsert {
  type: string;
  decision: string;
  rationale: string;
  confidence: string;
  outcome: string;
  alternativesJson: string | null;
  adrPath: string | null;
  confirmationState: string;
  decidedBy: string;
  createdAt: string;
}

/**
 * Run one write on the global store inside `BEGIN IMMEDIATE` and one capture
 * frame, so the sealer seals it as one transaction (no frame when capture is off).
 */
async function inGlobalCaptureFrame<T>(write: (db: DatabaseSync) => T): Promise<T> {
  const { getDualScopeNativeDb, openDualScopeDb } = await import('./dual-scope-db.js');
  const { finishCaptureFrame, openCaptureFrame } = await import('./sync/capture.js');
  const { currentWriteActorJson } = await import('./sync/write-actor.js');
  const db = getDualScopeNativeDb(await openDualScopeDb('global'));
  db.exec('BEGIN IMMEDIATE');
  try {
    const frame = openCaptureFrame(db, 'write', currentWriteActorJson());
    const out = write(db);
    finishCaptureFrame(db, frame);
    db.exec('COMMIT');
    return out;
  } catch (err) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw err;
  }
}

/**
 * Insert one observation into the global store's `brain_observations`, unless a
 * current observation of the same type with the same content hash already exists
 * there. The type is part of the match, so a lesson whose text also lives as a
 * plain observation is still stored as a lesson (T13988).
 *
 * The check and the insert run in one `BEGIN IMMEDIATE` transaction, so two
 * writers observing the same text cannot both insert (T13949).
 *
 * @param row - The observation's columns.
 * @returns The id of the existing duplicate (nothing inserted), or `null` when
 *   the row was inserted.
 * @task T13720
 * @task T13949
 */
export async function addGlobalObservation(row: GlobalObservationInsert): Promise<string | null> {
  // @sync-invariant none:input-shape the content_hash read only refuses a duplicate insert
  return inGlobalCaptureFrame((db) => {
    const existing = db
      .prepare(
        `SELECT id FROM main.brain_observations
         WHERE content_hash = ? AND type = ? AND invalid_at IS NULL LIMIT 1`,
      )
      .get(row.contentHash, row.type);
    if (existing) return String(existing.id);
    db.prepare(
      `INSERT INTO main.brain_observations
         (id, type, title, narrative, content_hash, source_type, agent,
          source_confidence, verified, quality_score, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.id,
      row.type,
      row.title,
      row.narrative,
      row.contentHash,
      row.sourceType,
      row.agent,
      row.sourceConfidence,
      row.verified ? 1 : 0,
      row.qualityScore,
      row.createdAt,
    );
    return null;
  });
}

/**
 * Set or clear `invalid_at` on listed rows of one main-brain memory table,
 * changing only rows whose current `invalid_at` equals `expected` (T13951).
 * Runs in one capture frame so the change syncs as one transaction.
 *
 * @param table - `patterns` or `observations`.
 * @param ids - Row ids.
 * @param invalidAt - New value: the quarantine timestamp, or `null` to restore.
 * @param expected - Required current value: `null` to quarantine, the timestamp to restore.
 * @param guardRules - Optional auto-row rule ids; a row must still match one of them,
 *   current and unverified, in the same statement (a row that stopped matching is skipped).
 * @returns Ids of the rows that changed.
 * @task T13951
 */
export async function setGlobalInvalidAtWhere(
  table: 'patterns' | 'observations',
  ids: readonly string[],
  invalidAt: string | null,
  expected: string | null,
  guardRules?: readonly AutoRowRuleId[],
): Promise<string[]> {
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => '?').join(',');
  const recheck = guardRules ? ` AND (${autoRowGuard(table, guardRules)})` : '';
  return inGlobalCaptureFrame((db) =>
    db
      .prepare(
        `UPDATE main.brain_${table} SET invalid_at = ?
         WHERE id IN (${placeholders}) AND invalid_at IS ?${recheck} RETURNING id`,
      )
      .all(invalidAt, ...ids, expected)
      .map((row) => String(row.id)),
  );
}

/**
 * Insert one decision into the global store's `brain_decisions`, allocating
 * the next `Dnnn` id inside the INSERT (race-free, as
 * {@link BrainDataAccessor.addDecisionWithSequentialId}).
 *
 * @param row - The decision's columns.
 * @returns The allocated decision id.
 * @task T13720
 */
export async function addGlobalDecision(row: GlobalDecisionInsert): Promise<string> {
  return inGlobalCaptureFrame((db) => {
    const inserted = db
      .prepare(
        `INSERT INTO main.brain_decisions
           (id, type, decision, rationale, confidence, outcome, alternatives_json,
            adr_path, confirmation_state, decided_by, created_at)
         VALUES ('D' || printf('%03d', COALESCE((SELECT MAX(CAST(substr(id, 2) AS INTEGER))
                   FROM main.brain_decisions WHERE id GLOB 'D[0-9]*'), 0) + 1),
                 ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING id`,
      )
      .get(
        row.type,
        row.decision,
        row.rationale,
        row.confidence,
        row.outcome,
        row.alternativesJson,
        row.adrPath,
        row.confirmationState,
        row.decidedBy,
        row.createdAt,
      ) as { id: string };
    return inserted.id;
  });
}

// ============================================================================
// M4 PLASTICITY AUX TABLE ACCESSORS (T673-M4)
// Minimal writers — Wave 1+ workers wire the full call paths.
// ============================================================================

/**
 * Insert one row into brain_weight_history.
 * Called by writeWeightHistory() in brain-stdp.ts for each LTP, LTD, Hebbian,
 * or prune event that crosses the 1e-6 negligibility threshold.
 *
 * @param cwd - Project root (locates brain.db). Defaults to process.cwd().
 * @param input - Row data. `changedAt` defaults to SQLite datetime('now').
 * @returns The inserted row with its generated id.
 *
 * @task T697
 * @epic T673
 */
export async function insertWeightHistoryRow(
  cwd: string | undefined,
  input: BrainWeightHistoryInsert,
): Promise<BrainWeightHistoryRow> {
  const db = await getBrainDb(cwd);
  const result = await db.insert(brainSchema.brainWeightHistory).values(input).returning();
  return result[0]!;
}

/**
 * Insert one row into brain_modulators.
 * Called by backfillRewardSignals() for each task outcome it processes.
 * Both this INSERT and the retrieval_log UPDATE MUST run in the same logical
 * pass but in separate transactions (no ATTACH) — see spec §4.3.
 *
 * @param cwd - Project root (locates brain.db). Defaults to process.cwd().
 * @param input - Row data. `createdAt` defaults to SQLite datetime('now').
 * @returns The inserted row with its generated id.
 *
 * @task T699
 * @epic T673
 */
export async function insertModulatorRow(
  cwd: string | undefined,
  input: BrainModulatorInsert,
): Promise<BrainModulatorRow> {
  const db = await getBrainDb(cwd);
  const result = await db.insert(brainSchema.brainModulators).values(input).returning();
  return result[0]!;
}

/**
 * Open a consolidation event row in brain_consolidation_events.
 * Call this at the START of runConsolidation before any steps execute.
 * Returns the new row id — pass it to logConsolidationComplete() when done.
 *
 * @param cwd - Project root (locates brain.db).
 * @param trigger - What initiated this consolidation run.
 * @param sessionId - Active session ID, if any.
 * @returns The id of the newly inserted row.
 *
 * @task T701
 * @epic T673
 */
export async function logConsolidationStart(
  cwd: string | undefined,
  trigger: string,
  sessionId?: string,
): Promise<number> {
  const db = await getBrainDb(cwd);
  const result = await db
    .insert(brainSchema.brainConsolidationEvents)
    .values({
      trigger,
      sessionId: sessionId ?? null,
      // stepResultsJson is required NOT NULL — use empty object as placeholder
      // until logConsolidationComplete updates it with final step results.
      stepResultsJson: '{}',
      succeeded: true,
    })
    .returning({ id: brainSchema.brainConsolidationEvents.id });
  return result[0]!.id;
}

/**
 * Complete a consolidation event row by updating it with final results.
 * Call this at the END of runConsolidation after all steps complete.
 *
 * @param cwd - Project root (locates brain.db).
 * @param id - Row id returned by logConsolidationStart.
 * @param stats - JSON-serializable step results object.
 * @param durationMs - Total wall-clock duration in milliseconds.
 * @param succeeded - Whether the run completed without error.
 * @returns The updated row.
 *
 * @task T701
 * @epic T673
 */
export async function logConsolidationComplete(
  cwd: string | undefined,
  id: number,
  stats: Record<string, unknown>,
  durationMs: number,
  succeeded = true,
): Promise<BrainConsolidationEventRow> {
  const db = await getBrainDb(cwd);
  const result = await db
    .update(brainSchema.brainConsolidationEvents)
    .set({
      stepResultsJson: JSON.stringify(stats),
      durationMs,
      succeeded,
    })
    .where(eq(brainSchema.brainConsolidationEvents.id, id))
    .returning();
  return result[0]!;
}
