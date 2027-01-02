/**
 * BRAIN lifecycle operations — temporal decay, memory consolidation, and tier promotion.
 *
 * Reduces confidence of stale learnings based on age, following an
 * exponential decay model: new_confidence = confidence * (decayRate ^ daysSinceUpdate).
 *
 * Consolidation folds old observations that say the same into one of them.
 *
 * Wave 3 additions (T549):
 * - runTierPromotion — promotes entries through short→medium→long based on citation count,
 *   age, and verification; soft-evicts stale short-term entries.
 * - runConsolidation — orchestrates all consolidation steps (dedup, quality recompute,
 *   tier promotion, contradiction detection, soft eviction, graph strengthening, summaries).
 *
 * @task T5394 T5395 T549
 * @epic T5149
 */

import type { DatabaseSync } from 'node:sqlite';
import { swallowed } from '../logger.js';
import { typedAll } from '../store/typed-query.js';
import type { PruneSweepReceipt, PruneSweepResult } from './brain-maintenance.js';
import type { BrainConsolidationObservationRow } from './brain-row-types.js';
import type { PruneStaleHistoryResult } from './brain-stdp.js';
import { EDGE_TYPES } from './edge-types.js';
import { autoRowExclusionClause, memoryEligibilityClause } from './eligibility.js';
import type { distilLessons, PromotedText, PruneStaleResult } from './sleep-consolidation.js';
import type { EvictionRecord, EvictionResult } from './stale-eviction.js';

// Part of the public `./memory` export; it lives with the evictions since T15929.
export type { EvictionRecord } from './stale-eviction.js';

/** Result from applying temporal decay. */
export interface DecayResult {
  updated: number;
  tablesProcessed: string[];
}

/**
 * Apply temporal decay to brain_learnings confidence values.
 *
 * Entries older than `olderThanDays` have their confidence reduced
 * by an exponential decay factor based on the number of days since
 * their last update (or creation if never updated).
 *
 * Formula: new_confidence = confidence * (decayRate ^ daysSinceUpdate)
 *
 * @param projectRoot - Project root directory for brain.db resolution
 * @param options - Decay configuration
 * @returns Count of updated rows and tables processed
 */
export async function applyTemporalDecay(
  projectRoot: string,
  options?: { decayRate?: number; olderThanDays?: number },
): Promise<DecayResult> {
  const decayRate = options?.decayRate ?? 0.995;
  const olderThanDays = options?.olderThanDays ?? 30;

  // Ensure brain.db is initialized
  const { getBrainDb, getBrainNativeDb } = await import('../store/memory-sqlite.js');
  await getBrainDb(projectRoot);
  const nativeDb = getBrainNativeDb(projectRoot);

  if (!nativeDb) {
    return { updated: 0, tablesProcessed: [] };
  }

  // Calculate the cutoff date
  const cutoffDate = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000)
    .toISOString()
    .replace('T', ' ')
    .slice(0, 19);

  // Update learnings: reduce confidence based on age since last update (or creation).
  // SQLite's julianday function computes the difference in days.
  // We use COALESCE to prefer updated_at over created_at for the age calculation.
  const stmt = nativeDb.prepare(`
    UPDATE brain_learnings
    SET confidence = confidence * POWER(?, julianday('now') - julianday(COALESCE(updated_at, created_at))),
        updated_at = datetime('now')
    WHERE COALESCE(updated_at, created_at) < ?
      AND confidence > 0.01
  `);

  const result = stmt.run(decayRate, cutoffDate);
  const updated = typeof result.changes === 'number' ? result.changes : 0;

  return {
    updated,
    tablesProcessed: ['brain_learnings'],
  };
}

// ============================================================================
// Memory Consolidation (T5395)
// ============================================================================

/** Result from consolidating memories. */
export interface ConsolidationResult {
  grouped: number;
  merged: number;
  /** Copies superseded by the one that stays (T13061: content unchanged). */
  archived: number;
  /** Rollback receipt of the run, when it superseded anything (T13061). */
  receiptPath?: string;
}

/**
 * Fold old observations that say the same into one of them.
 *
 * Two observations say the same when type, project, peer, title and narrative
 * are equal but for white space (Step 1 finds only an equal `content_hash`). The
 * verified or else the best copy stays; each other copy is superseded by it
 * with its content unchanged (T13061), under a receipt that makes the run
 * reversible (`cleo memory supersede-rollback`). A verified row is never
 * retired.
 *
 * No model runs here, so rows that are only alike stay as they are: until
 * T15928 they were replaced by one row that listed their titles, which hid
 * distinct notes the owner had verified.
 *
 * @param projectRoot - Project root directory for brain.db resolution
 * @param options - `olderThanDays` (default 90) and the most copies to retire (`maxRows`)
 * @returns Counts of grouped, merged, and archived observations
 */
export async function consolidateMemories(
  projectRoot: string,
  options?: { olderThanDays?: number; maxRows?: number },
): Promise<ConsolidationResult> {
  const olderThanDays = options?.olderThanDays ?? 90;
  const none: ConsolidationResult = { grouped: 0, merged: 0, archived: 0 };

  const { getBrainDb, getBrainNativeDb } = await import('../store/memory-sqlite.js');
  await getBrainDb(projectRoot);
  const nativeDb = getBrainNativeDb(projectRoot);
  if (!nativeDb) return none;

  const cutoffDate = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000)
    .toISOString()
    .replace('T', ' ')
    .slice(0, 19);
  const rows = typedAll<
    BrainConsolidationObservationRow & {
      verified: number | null;
      peer_id: string;
      peer_scope: string;
    }
  >(
    nativeDb.prepare(`
      SELECT id, type, title, narrative, project, created_at, verified, peer_id, peer_scope
      FROM brain_observations
      WHERE created_at < ?
        AND superseded_by IS NULL
        AND invalid_at IS NULL
        AND COALESCE(narrative, '') NOT LIKE '[ARCHIVED]%'
      ORDER BY COALESCE(verified, 0) DESC, quality_score DESC, citation_count DESC, id
    `),
    cutoffDate,
  );

  const plain = (text: string | null): string => (text ?? '').replace(/\s+/g, ' ').trim();
  const survivors = new Map<string, string>();
  const links: Array<{ id: string; survivorId: string }> = [];
  for (const row of rows) {
    // Search filters on the peer, so a copy is no stand-in for the one of another peer.
    const key = JSON.stringify([
      row.type,
      row.project,
      row.peer_id,
      row.peer_scope,
      plain(row.title),
      plain(row.narrative),
    ]);
    const survivorId = survivors.get(key);
    if (survivorId === undefined) survivors.set(key, row.id);
    else if (!row.verified) links.push({ id: row.id, survivorId });
  }
  links.splice(options?.maxRows ?? links.length);
  if (links.length === 0) return none;

  const now = new Date().toISOString().replace('T', ' ').slice(0, 23);
  // Imported lazily: doctor loads this module, and its startup graph is budgeted (gate 39).
  const { defaultSupersedeReceiptPath, supersedeWithReceipt } = await import(
    './observation-supersede.js'
  );
  const receiptPath = defaultSupersedeReceiptPath(projectRoot, 'consolidate', now);
  const receipt = await supersedeWithReceipt(nativeDb, {
    kind: 'consolidate',
    supersededAt: now,
    links,
    created: [],
    receiptPath,
  });
  const merged = new Set(links.map((link) => link.survivorId)).size;
  return {
    grouped: links.length + merged,
    merged,
    archived: receipt.applied?.length ?? 0,
    receiptPath,
  };
}

// ============================================================================
// Tier Promotion (T549 Wave 3-B)
// ============================================================================

/** A single promoted or evicted entry record. */
export interface PromotionRecord {
  id: string;
  table: string;
  fromTier: string;
  toTier: string;
  reason: string;
}

/** Result from runTierPromotion. */
export interface PromotionResult {
  promoted: PromotionRecord[];
  evicted: EvictionRecord[];
  /** Receipt of the evictions (T15929); absent when none were made. */
  evictionReceipt?: string;
}

/**
 * Run tier promotion for all memory tables.
 *
 * Promotion rules (per spec §1.1–§1.3, relaxed in T614):
 * - short → medium:
 *     A. (citationCount >= 3 AND age > 24h) — citation-based track
 *     B. (qualityScore >= 0.7 AND age > 24h) — quality fast-track
 *     C. (verified = true AND age > 24h) — owner-verified track
 *   Note: `verified` is no longer a hard gate for routes A and B.
 *   Requiring verified=true on all paths caused all 235 short-tier observations
 *   to be permanently stuck (T614 bug).
 * - medium → long:
 *     (citationCount >= 5 AND age > 7 days) OR (verified = true AND age > 7 days)
 *   Verified entries accelerate to long-tier without citation threshold.
 *
 * Eviction rules:
 * - short-term entries older than 7 days with no promotion eligibility are
 *   soft-evicted (invalidAt = now), at most a capped number a run and under a
 *   receipt (`evictStaleMemories`, T15929).
 * - decisions, verified entries and long-term entries are NEVER auto-evicted.
 *
 * @param projectRoot - Project root directory for brain.db resolution
 * @param maxRows - Most entries to evict, when that is less than the cap of the step
 * @param judge - Judges the entries about to be evicted, after the promotions and before the
 *   evictions (T16870). Gets how many the step may evict, returns how many of these it settled: the
 *   rule evicts only the rest.
 * @returns Lists of promoted and evicted entries
 */
export async function runTierPromotion(
  projectRoot: string,
  maxRows?: number,
  judge?: (maxRows: number) => Promise<number>,
): Promise<PromotionResult> {
  const { getBrainDb, getBrainNativeDb } = await import('../store/memory-sqlite.js');
  await getBrainDb(projectRoot);
  const nativeDb = getBrainNativeDb(projectRoot);

  if (!nativeDb) {
    return { promoted: [], evicted: [] };
  }

  const promoted = promoteTiers(nativeDb);
  // --- soft eviction of stale short-term entries (T15929) ---
  const { EVICTION_MAX_PER_PASS, evictStaleMemories } = await import('./stale-eviction.js');
  const may = Math.min(maxRows ?? EVICTION_MAX_PER_PASS, EVICTION_MAX_PER_PASS);
  const settled = judge ? await judge(may) : 0;
  const { evicted, receiptPath } = evictStaleMemories(nativeDb, projectRoot, 'short', {
    maxRows: may - settled,
  });
  return { promoted, evicted, ...(receiptPath && { evictionReceipt: receiptPath }) };
}

/**
 * The promotions of {@link runTierPromotion}, without its evictions.
 *
 * @param nativeDb - The project brain handle.
 * @returns The promoted entries.
 */
export function promoteTiers(nativeDb: DatabaseSync): PromotionRecord[] {
  const promoted: PromotionRecord[] = [];
  const now = new Date().toISOString().replace('T', ' ').slice(0, 19);

  // Threshold timestamps
  const age24h = new Date(Date.now() - 24 * 60 * 60 * 1000)
    .toISOString()
    .replace('T', ' ')
    .slice(0, 19);
  const age7d = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
    .toISOString()
    .replace('T', ' ')
    .slice(0, 19);
  // Tables + their date column name (mixed conventions in schema)
  const tables = [
    { table: 'brain_observations', kind: 'observations', dateCol: 'created_at' },
    { table: 'brain_learnings', kind: 'learnings', dateCol: 'created_at' },
    { table: 'brain_patterns', kind: 'patterns', dateCol: 'extracted_at' },
    { table: 'brain_decisions', kind: 'decisions', dateCol: 'created_at' },
  ] as const;

  for (const { table, kind, dateCol } of tables) {
    // T13947: auto rows (dispatch traces, doc-attachment records, task stubs)
    // are never promoted, whatever citation count they collected while reads
    // still bumped it.
    const notAuto = autoRowExclusionClause(kind);
    // --- short → medium promotion ---
    // Three criteria (union — verified is no longer a hard gate for A/B paths):
    //   A. citationCount >= 3 AND age > 24h  (citation track — no verified requirement)
    //   B. quality_score >= 0.7 AND age > 24h (quality fast-track — no verified requirement)
    //   C. verified = 1 AND age > 24h         (owner-verified track)
    interface TierRow {
      id: string;
      citation_count: number;
      quality_score: number | null;
      verified: number;
    }
    let shortToMedium: TierRow[] = [];
    try {
      shortToMedium = typedAll<TierRow>(
        nativeDb.prepare(`
          SELECT id, citation_count, quality_score, verified
          FROM ${table}
          WHERE memory_tier = 'short'${memoryEligibilityClause(kind)}
            AND ${dateCol} < ?${notAuto}
            AND (
              citation_count >= 3
              OR quality_score >= 0.7
              OR verified = 1
            )
        `),
        age24h,
      );
    } catch (err) {
      swallowed('brain-lifecycle.promoteTiers', err);
      // Table may lack columns on older DB — best-effort
      continue;
    }

    for (const row of shortToMedium) {
      try {
        let reason: string;
        if (row.citation_count >= 3) {
          reason = `citationCount=${row.citation_count} >= 3, age > 24h`;
        } else if ((row.quality_score ?? 0) >= 0.7) {
          reason = `qualityScore=${row.quality_score?.toFixed(2)} >= 0.70, age > 24h`;
        } else {
          reason = `verified=true, age > 24h`;
        }
        // T743: persist tier_promoted_at + tier_promotion_reason for audit trail
        nativeDb
          .prepare(
            `UPDATE ${table} SET memory_tier = 'medium', updated_at = ?, tier_promoted_at = ?, tier_promotion_reason = ? WHERE id = ?`,
          )
          .run(now, now, reason, row.id);
        promoted.push({ id: row.id, table, fromTier: 'short', toTier: 'medium', reason });
      } catch (err) {
        swallowed('brain-lifecycle.promoteTiers', err);
        /* best-effort */
      }
    }

    // --- medium → long promotion ---
    // Two criteria (union — verified accelerates to long without citation threshold):
    //   A. citationCount >= 5 AND age > 7d
    //   B. verified = 1 AND age > 7d (owner-verified accelerated track)
    let mediumToLong: TierRow[] = [];
    try {
      mediumToLong = typedAll<TierRow>(
        nativeDb.prepare(`
          SELECT id, citation_count, quality_score, verified
          FROM ${table}
          WHERE memory_tier = 'medium'${memoryEligibilityClause(kind)}
            AND ${dateCol} < ?${notAuto}
            AND (citation_count >= 5 OR verified = 1)
        `),
        age7d,
      );
    } catch (err) {
      swallowed('brain-lifecycle.promoteTiers', err);
      continue;
    }

    for (const row of mediumToLong) {
      try {
        const reason =
          row.citation_count >= 5
            ? `citationCount=${row.citation_count} >= 5, age > 7d`
            : `verified=true, age > 7d`;
        // T743: persist tier_promoted_at + tier_promotion_reason for audit trail
        nativeDb
          .prepare(
            `UPDATE ${table} SET memory_tier = 'long', updated_at = ?, tier_promoted_at = ?, tier_promotion_reason = ? WHERE id = ?`,
          )
          .run(now, now, reason, row.id);
        promoted.push({ id: row.id, table, fromTier: 'medium', toTier: 'long', reason });
      } catch (err) {
        swallowed('brain-lifecycle.promoteTiers', err);
        /* best-effort */
      }
    }
  }

  return promoted;
}

// ============================================================================
// Typed Promotion (T1001) — composite 6-signal scorer
// ============================================================================

/** One promoted observation record from promoteObservationsToTyped. */
export interface TypedPromotionRecord {
  /** brain_observations.id */
  observationId: string;
  /** Observation type (e.g. 'discovery', 'decision', 'feature') */
  observationType: string;
  /** Target typed table tier ('learning' | 'pattern') */
  toTier: string;
  /** Composite score that crossed the threshold */
  score: number;
  /** ID of the row written to brain_promotion_log */
  logId: string;
}

/** Result from promoteObservationsToTyped. */
export interface TypedPromotionResult {
  /** Observations that crossed the threshold and were logged for promotion */
  promoted: TypedPromotionRecord[];
  /** Observations that were evaluated but did not cross the threshold */
  skippedCount: number;
  /** Observations already logged in brain_promotion_log (skipped for idempotency) */
  alreadyPromotedCount: number;
}

/**
 * Most observations that wait to become a lesson or pattern, and so most that one run turns into
 * one (T16912): one question to the model. A large store has some dozens; the best come first.
 */
export const PROMOTIONS_PER_RUN = 10;

/**
 * The entries of the promotion log that wait for their lesson. One that is done says so in its
 * rationale. It had columns of its own once; the joint store lacks them, and adding them would hold
 * the sync of every computer with an older CLEO, which refuses a column it does not know (T16912).
 */
export const WAITING =
  "decided_by = 'composite-scorer' AND json_extract(rationale_json, '$.fulfilled') IS NULL";

/**
 * Scan unpromoted brain_observations and promote eligible entries via composite scoring.
 *
 * Uses a 6-signal composite scorer (promotion-score.ts) instead of the legacy 3-rule
 * OR union. Entries that cross the threshold get an audit row in brain_promotion_log.
 * Re-running is idempotent — observations already in brain_promotion_log are skipped.
 *
 * Signal weights (see promotion-score.ts for exact values):
 *  1. citation_count    — normalised retrieval frequency
 *  2. quality_score     — content richness at insert time
 *  3. stability_score   — biological-analog consolidation metric
 *  4. recency           — inverse age decay
 *  5. user_verified     — hard boost for owner-verified entries
 *  6. outcome_correlated — tied to a completed task outcome
 *
 * This function writes to brain_promotion_log only. {@link fulfillPromotionLog} makes the lesson or
 * pattern from the entry; both run in Step 3b of a consolidation (T16912).
 *
 * Every live observation is scored, those in the long tier too, and the best ones are taken. Until
 * T16912 nothing called this, it looked at the newest 100 only, and it left the long tier out,
 * where every observation that reaches the threshold sits.
 *
 * @param projectRoot - Project root directory for brain.db resolution
 * @param limit - Most observations that may wait in the log (default {@link PROMOTIONS_PER_RUN})
 * @param threshold - Minimum composite score to trigger promotion (default 0.6)
 * @returns Summary of promoted, skipped, and already-promoted observations
 *
 * @task T1001
 * @epic T1000
 */
export async function promoteObservationsToTyped(
  projectRoot: string,
  limit = PROMOTIONS_PER_RUN,
  threshold?: number,
): Promise<TypedPromotionResult> {
  const {
    computePromotionScore,
    computePromotionRationale,
    mapObservationTypeToTier,
    PROMOTION_THRESHOLD,
  } = await import('./promotion-score.js');

  const effectiveThreshold = threshold ?? PROMOTION_THRESHOLD;

  const { getBrainDb, getBrainNativeDb } = await import('../store/memory-sqlite.js');
  await getBrainDb(projectRoot);
  const nativeDb = getBrainNativeDb(projectRoot);

  if (!nativeDb) {
    return { promoted: [], skippedCount: 0, alreadyPromotedCount: 0 };
  }

  const promoted: TypedPromotionRecord[] = [];
  const now = new Date().toISOString().replace('T', ' ').slice(0, 19);

  interface ObsRow {
    id: string;
    type: string;
    citation_count: number;
    quality_score: number | null;
    stability_score: number | null;
    created_at: string;
    verified: number;
  }

  const candidates = typedAll<ObsRow>(
    nativeDb.prepare(`
      SELECT o.id, o.type, o.citation_count, o.quality_score, o.stability_score, o.created_at,
             o.verified
      FROM main.brain_observations o
      WHERE NOT EXISTS (
          SELECT 1 FROM main.brain_promotion_log p WHERE p.observation_id = o.id
        )${memoryEligibilityClause('observations', 'o')}${autoRowExclusionClause('observations', 'o')}
    `),
  );
  const alreadyPromotedCount = Number(
    nativeDb
      .prepare('SELECT COUNT(DISTINCT observation_id) AS n FROM main.brain_promotion_log')
      .get()?.n ?? 0,
  );

  // Without a model the picked ones wait, so do not pick more in every run.
  const waiting = Number(
    nativeDb.prepare(`SELECT COUNT(*) AS n FROM main.brain_promotion_log WHERE ${WAITING}`).get()
      ?.n ?? 0,
  );

  const scored = candidates.map((row) => {
    const signals = {
      citationCount: row.citation_count ?? 0,
      qualityScore: row.quality_score,
      stabilityScore: row.stability_score,
      createdAt: row.created_at,
      userVerified: row.verified ?? 0,
      outcomeCorrelated: 0, // future: wire to task outcome correlation
    };
    return { row, signals, score: computePromotionScore(signals) };
  });
  const qualified = scored
    .filter(({ score }) => score >= effectiveThreshold)
    .sort((a, b) => b.score - a.score || a.row.id.localeCompare(b.row.id));
  const skippedCount = scored.length - qualified.length;

  const insert = nativeDb.prepare(
    `INSERT OR IGNORE INTO brain_promotion_log
      (id, observation_id, from_tier, to_tier, score, decided_at, decided_by, rationale_json)
     VALUES (?, ?, 'observation', ?, ?, ?, 'composite-scorer', ?)`,
  );
  for (const { row, signals, score } of qualified.slice(0, Math.max(0, limit - waiting))) {
    const toTier = mapObservationTypeToTier(row.type);
    const logId = `promo-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    insert.run(
      logId,
      row.id,
      toTier,
      score,
      now,
      JSON.stringify(computePromotionRationale(signals, effectiveThreshold)),
    );
    promoted.push({ observationId: row.id, observationType: row.type, toTier, score, logId });
  }

  return { promoted, skippedCount, alreadyPromotedCount };
}

// ============================================================================
// Extended Consolidation (T549 Wave 3-D)
// ============================================================================

/**
 * Metrics from the auto-extract promotion pipeline (T1903).
 *
 * Tracks how many brain_promotion_log entries were fulfilled (converted
 * to actual brain_learnings/brain_patterns rows) during a consolidation
 * cycle. Surfaced in `cleo doctor brain` for observability.
 */
export interface AutoExtractMetrics {
  /** Total promotion_log rows processed in this run. */
  invocations: number;
  /** Rows that passed dedup and were eligible for storage. */
  candidates: number;
  /** New rows inserted into brain_learnings or brain_patterns. */
  promoted: number;
  /** Existing rows matched by normalized content after a hash miss. */
  merged: number;
  /** Entries without an answer of the model; the next run asks again (T16912). */
  waiting: number;
  /** Per-reason rejection counts. */
  rejected: {
    already_fulfilled: number;
    store_error: number;
    no_narrative: number;
    /** Reports of their day, without a lasting lesson (T16912). */
    no_lesson: number;
    dedup_hash: number;
    other: number;
  };
}

/** Options of {@link runConsolidation} (T14749). */
export interface RunConsolidationOptions {
  /**
   * Run the steps that act on the global NEXUS store (Step 6c plasticity
   * decay). Default true; a caller consolidating many stores in one pass sets
   * false and runs them once itself.
   */
  includeGlobalSteps?: boolean;
  /**
   * Checked before each step: a non-null reason stops the run there, and the
   * result's `stoppedBefore` names the step and the reason.
   */
  shouldStop?: () => string | null;
  /**
   * Whether Step 10 may call the configured AI model. Default true; a run nobody
   * started sets false, because it would spend money and send memory text to a
   * provider without anyone asking for it (T15926).
   */
  callModels?: boolean;
  /**
   * Whether Steps 9b and 9c may change the learned weights of graph links. Default false; only a
   * command a person starts sets true: one pass queues a sync row for every link, event and history row
   * it writes, over 590,000 on the cleocode store (T15928).
   */
  learnWeights?: boolean;
  /**
   * Most memories all steps of the run may end together (T16866); each step keeps its own limit
   * too. Default: no common limit, for a run a person starts. A run nobody started sets
   * {@link UNATTENDED_MAX_ENDED}.
   */
  maxEnded?: number;
}

/** Most memories one unattended consolidation run ends, over all its steps (T16866). */
export const UNATTENDED_MAX_ENDED = 50;

/** Extended result returned by runConsolidation. */
export interface RunConsolidationResult {
  /** Entries merged by dedup pass. */
  deduplicated: number;
  /** Entries whose quality score was recomputed. */
  qualityRecomputed: number;
  /** Tier promotions applied. */
  tierPromotions: PromotionResult;
  /** Contradiction pairs found. */
  contradictions: number;
  /**
   * Contradiction pairs penalised by this run (T13060). A pair is penalised
   * once; pairs an earlier run penalised are counted in `contradictions` only.
   * `receiptPath` reverses the run (`cleo memory contradiction-rollback`).
   */
  contradictionPenalties?: {
    penalised: Array<{
      table: string;
      entryAId: string;
      entryBId: string;
      contradictedId: string;
      qualityBefore: number | null;
      qualityAfter: number;
    }>;
    receiptPath?: string;
  };
  /** Entries soft-evicted (low quality medium-term). */
  softEvicted: number;
  /** Receipt of the Step 5 evictions (T15929); absent when none were made. */
  softEvictReceipt?: string;
  /** Graph edges strengthened (BRAIN brain_page_edges, Step 6). */
  edgesStrengthened: number;
  /** NEXUS nexus_relations edges strengthened by co-access (Step 6b, T998). */
  nexusEdgesStrengthened: number;
  /**
   * Steps that failed, with the reason (T16870). Absent when none did. The run goes on after a
   * failed step, so a count of 0 alone does not say that there was nothing to do.
   */
  failedSteps?: Array<{ step: string; what: string; error: string }>;
  /** Set when `shouldStop` ended the run: the step not started and why (T14749). */
  stoppedBefore?: { step: string; reason: string };
  /** NEXUS nexus_relations edges decayed by plasticity time-decay (Step 6c, T1072). */
  nexusEdgesDecayed?: number;
  /** Summary nodes generated. */
  summariesGenerated: number;
  /** Code↔memory graph links created. */
  graphLinksCreated?: number;
  /**
   * Auto-extract promotion result from Step 3b (T1903).
   * Counts how many promotion_log entries were fulfilled (written to brain_learnings/brain_patterns).
   */
  autoExtractPromotion?: AutoExtractMetrics;
  /**
   * Pattern dedup result from Step 4b (T1896).
   * Counts near-duplicate brain_patterns rows invalidated (never deleted,
   * T13062) in this consolidation cycle.
   */
  patternDeduped?: number;
  /**
   * Receipt of the Step 4b invalidations (T13062): the ids and the
   * `invalid_at` written. Absent when nothing was invalidated.
   */
  patternDedupReceipt?: PruneSweepReceipt;
  /** R-STDP reward backfill result from step 9a (T681). */
  rewardBackfilled?: {
    rowsLabeled: number;
    rowsSkipped: number;
  };
  /** STDP plasticity result from step 9b. */
  stdpPlasticity?: {
    ltpEvents: number;
    ltdEvents: number;
    edgesCreated: number;
    pairsExamined: number;
    /** Links written, and retrievals that wait for the next pass (T16863). */
    linksWritten?: number;
    retrievalsLeft?: number;
  };
  /**
   * Homeostatic decay result from step 9c (T690).
   * Counts edges that had their weight reduced (decayed) and edges pruned to
   * weight 0 (kept, never deleted — T13062).
   */
  homeostaticDecay?: {
    edgesDecayed: number;
    edgesPruned: number;
  };
  /**
   * Retention report from step 9d (T10348 · T13062).
   * The dream cycle never deletes history: this is a dry run counting the
   * brain_plasticity_events and brain_weight_history rows past retention,
   * which only the explicit `cleo brain compact --apply` removes. `skipped:true`
   * indicates the operator-override env var
   * (`CLEO_BRAIN_HISTORY_RETENTION_DAYS=0`) disabled the step.
   */
  historyRetention?: PruneStaleHistoryResult;
  /**
   * Outcome correlation result from Step 9a.5 (T994).
   * Populated when correlateOutcomes ran during consolidation.
   */
  outcomeCorrelation?: {
    boosted: number;
    penalized: number;
    flaggedForPruning: number;
  };
  /**
   * LLM-driven sleep consolidation result from Step 10 (T734).
   * Populated when sleep consolidation ran. Absent when skipped (disabled or no LLM).
   */
  sleepConsolidation?: {
    ran: boolean;
    /**
     * True when the run made model calls and none answered, so only the
     * conservative structural fallback ran (T13063).
     */
    degraded: boolean;
    /**
     * True when prune had candidates but no usable model answer; set even when
     * another step's call was answered (T13063).
     */
    pruneDegraded: boolean;
    /** Who decided about the stale memories (T16870); absent when there were none. */
    pruneDecidedBy?: 'model' | 'rule' | 'nobody';
    /**
     * True when merge proposed near-duplicate pairs but got no usable model
     * answer, so it kept both rows of every pair (T13063).
     */
    mergeDegraded: boolean;
    merged: number;
    /** Near-duplicate pair merges rolled back on failure (T14639). */
    mergeFailed: number;
    /**
     * Near-duplicate pairs left unmerged because their `supersedes` edge
     * already exists (T14640, T14648).
     */
    mergeSkipped: number;
    /** Why the merge step failed, or its first rolled-back pair (T14639). */
    mergeError?: string;
    pruned: number;
    patternsGenerated: number;
    insightsStored: number;
  };
  /**
   * Prune sweep result from Step 9f (T995 · T13062).
   * Invalidates (sets `invalid_at` on) confirmed noise: prune_candidate=1 AND
   * quality<0.2 AND citations=0 AND age>30d; never deletes. Carries the
   * receipt of invalidated ids, stored with this run in
   * brain_consolidation_events (Step 9e).
   * Populated when the step ran (always in runConsolidation — best-effort).
   */
  pruneSweep?: PruneSweepResult;
  /**
   * Tier-2 attention consolidation result from Step 9g (T11382 · Epic T11289).
   *
   * The dream-cycle's review of the `brain_attention` working-memory buffer:
   * salient entries promoted to durable memory via the sticky-convert conduit,
   * noise/expired entries discarded via the homeostatic sweep, mid-salience
   * entries kept open. Populated when the step ran (always in runConsolidation —
   * best-effort). See `attention-consolidate.ts`.
   */
  attentionConsolidation?: {
    /** Live attention entries reviewed this cycle. */
    reviewed: number;
    /** Entries promoted to durable memory via the conduit. */
    promoted: number;
    /** Entries left `open` for the next cycle. */
    kept: number;
    /** Entries swept to `discarded` (TTL/decay). */
    discarded: number;
  };
}

/**
 * Write one run to `brain_consolidation_events`: trigger, session, what each step did, duration.
 * Best-effort: a failure is logged and never ends the run.
 */
async function recordConsolidation(
  projectRoot: string,
  sessionId: string | null | undefined,
  trigger: string,
  result: RunConsolidationResult,
  startedMs: number,
  succeeded: boolean,
): Promise<void> {
  try {
    const { getBrainDb, getBrainNativeDb } = await import('../store/memory-sqlite.js');
    await getBrainDb(projectRoot);
    const nativeDb = getBrainNativeDb(projectRoot);
    // Guard: brain_consolidation_events must exist (M4 migration)
    const table = nativeDb
      ?.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get('brain_consolidation_events');
    if (!nativeDb || !table) return;
    nativeDb
      .prepare(
        `INSERT INTO brain_consolidation_events
           (trigger, session_id, step_results_json, duration_ms, succeeded)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        trigger,
        sessionId ?? null,
        JSON.stringify(result),
        Date.now() - startedMs,
        succeeded ? 1 : 0,
      );
  } catch (err) {
    console.warn('[consolidation] Step 9e consolidation event log failed:', err);
  }
}

/**
 * Run the full sleep-time consolidation pipeline.
 *
 * This is the "Letta OS sleep-time compute" pattern — consolidation runs
 * during idle time (after session end), never during active work.
 *
 * Steps (in order):
 *   1. Deduplication — merge entries with >0.85 content similarity
 *   2. Quality recompute — recalculate scores with current age/citations
 *   3. Tier promotion — runTierPromotion(); a model may judge what is about to be evicted (T16870)
 *   4. Contradiction detection — from brain-consolidator
 *   5. Soft eviction — invalidate low-quality medium-term entries
 *   6. Graph edge strengthening — increment weight on frequently-traversed edges
 *   7. Summary generation — existing consolidateMemories() for large clusters
 *   8. Code↔memory graph linking
 *   9a. R-STDP reward backfill — assign reward_signal from task outcomes (T681)
 *   9a.5. Outcome correlation — correlateOutcomes quality adjustments (T994)
 *   9b. STDP timing-dependent plasticity — apply Δw using reward_signal (T679)
 *   9c. Homeostatic decay — synaptic scaling; pruned edges drop to weight 0 (T690)
 *   9d. History retention — report rows past retention; never deletes (T10348 · T13062)
 *   9e. Consolidation event log — INSERT into brain_consolidation_events (T694)
 *   9f. Prune sweep — invalidate prune_candidate=1 + quality<0.2 + citations=0 + age>30d (T995)
 *
 * No step deletes memory (T13062): pruned rows are invalidated with a receipt,
 * and purging is the explicit `cleo brain compact --apply`. The only DELETEs a
 * dream may issue are on tables classified `derived` (local caches rebuilt from
 * synced rows and never replicated, e.g. the surprisal tree in
 * `brain_memory_trees`, rebuilt by Step 10).
 *
 * All steps are BEST-EFFORT — any step failure is caught and logged to console.warn.
 *
 * @param projectRoot - Project root directory for brain.db resolution
 * @param sessionId - Active session ID, passed to backfillRewardSignals (Step 9a).
 *   If null/undefined, Step 9a is a no-op (no task correlation available).
 * @param trigger - What triggered this consolidation run (for observability).
 *   Defaults to 'session_end'. Written to brain_consolidation_events.
 * @param options - Global-step switch and a between-step stop check (T14749);
 *   a stopped run returns early with `stoppedBefore` set.
 * @returns Aggregated counts from each consolidation step
 * @throws {SleepMergeAbortedError} When a sleep merge rollback failed inside a
 *   caller transaction: the caller must roll that transaction back (T14653).
 * @throws {CleoError} `E_BRAIN_STORE_MISSING` before any step runs when the
 *   project has no brain store (T14748).
 */
export async function runConsolidation(
  projectRoot: string,
  sessionId?: string | null,
  trigger: 'session_end' | 'maintenance' | 'scheduled' | 'manual' = 'session_end',
  options: RunConsolidationOptions = {},
): Promise<RunConsolidationResult> {
  // T14748: fail before any step runs when the project has no store; the
  // first step would otherwise create an empty one and every step report 0.
  const { assertProjectBrainStore } = await import('../store/memory-sqlite.js');
  await assertProjectBrainStore(projectRoot);

  const consolidationStartMs = Date.now();

  const result: RunConsolidationResult = {
    deduplicated: 0,
    qualityRecomputed: 0,
    tierPromotions: { promoted: [], evicted: [] },
    contradictions: 0,
    softEvicted: 0,
    edgesStrengthened: 0,
    nexusEdgesStrengthened: 0,
    summariesGenerated: 0,
  };

  // T14749: a budgeted caller stops the run between steps, never inside one. A run that stops
  // before Step 9e is recorded as a partial one, so the cooldown of the dreams starts (T16866).
  const halt = async (step: string): Promise<boolean> => {
    const reason = options.shouldStop?.() ?? null;
    if (reason === null) return false;
    result.stoppedBefore = { step, reason };
    if (step !== '1' && step !== '10')
      await recordConsolidation(
        projectRoot,
        sessionId,
        trigger,
        result,
        consolidationStartMs,
        false,
      );
    return true;
  };

  const failed = (step: string, what: string, err: unknown): void => {
    console.warn(`[consolidation] Step ${step} ${what} failed:`, err); // json-stream-hygiene-allowed: matches the best-effort console.warn pattern in this file
    result.failedSteps ??= [];
    result.failedSteps.push({
      step,
      what,
      error: err instanceof Error ? err.message : String(err),
    });
  };
  // Shared by the model prune in Step 3 and by Step 10, which reports both (T16870).
  const modelCalls = { attempted: 0, answered: 0, allowed: options.callModels !== false };
  let modelPrune: PruneStaleResult | undefined;

  // T16866: what the steps may still end together. A step that fails may have ended rows before it
  // did, so it leaves nothing for the steps after it.
  let mayEnd = options.maxEnded ?? Number.POSITIVE_INFINITY;
  const ending = async (step: (maxRows: number) => Promise<number>): Promise<void> => {
    const before = mayEnd;
    if (Number.isFinite(before)) mayEnd = 0;
    mayEnd = before - (await step(before));
  };

  if (await halt('1')) return result;

  // Step 1: Deduplication (embedding-based when available)
  try {
    await ending(async (maxRows) => {
      result.deduplicated = await deduplicateByEmbedding(projectRoot, maxRows);
      return result.deduplicated;
    });
  } catch (err) {
    failed('1', 'deduplication', err);
  }

  if (await halt('2')) return result;

  // Step 2: Quality recompute (age + citation factor)
  try {
    const recomputed = await recomputeQualityScores(projectRoot);
    result.qualityRecomputed = recomputed;
  } catch (err) {
    failed('2', 'quality recompute', err);
  }

  if (await halt('3')) return result;

  // Step 3: Tier promotion
  try {
    // T16870: a model may judge what this step is about to evict. If it is set up but fails, nothing
    // is evicted in this run.
    const { pruneStaleWithModel } = await import('./sleep-consolidation.js');
    await ending(async (maxRows) => {
      let pruned = 0;
      const judge = async (may: number): Promise<number> => {
        try {
          modelPrune = await pruneStaleWithModel(projectRoot, modelCalls, may);
          pruned = modelPrune.pruned;
          // The model saw all that may go, so the rule has nothing to add to its judgment.
          if (modelPrune.decidedBy !== 'nobody') return modelPrune.decidedBy === 'model' ? may : 0;
          failed(
            '3',
            'model prune',
            new Error('no usable model answer; no stale memory was ended'),
          );
        } catch (err) {
          failed('3', 'model prune', err);
          // It may have ended rows before it failed. Under a common limit they count as used up.
          if (Number.isFinite(maxRows)) pruned = may;
        }
        return may; // nothing ends in this run; the next dream asks again
      };
      result.tierPromotions = await runTierPromotion(projectRoot, maxRows, judge);
      return result.tierPromotions.evicted.length + pruned;
    });
  } catch (err) {
    failed('3', 'tier promotion', err);
  }

  if (await halt('3b')) return result;

  // Step 3b: take lessons and patterns out of the best observations (T1903, T16912): the first call
  // picks them and writes them down, the second makes the entries.
  try {
    await promoteObservationsToTyped(projectRoot);
    const { distilLessons } = await import('./sleep-consolidation.js');
    let answer: Awaited<ReturnType<typeof distilLessons>> | undefined;
    result.autoExtractPromotion = await fulfillPromotionLog(projectRoot, async (texts) => {
      answer = await distilLessons(projectRoot, modelCalls, texts);
      return answer;
    });
    if (answer === 'no-answer')
      failed('3b', 'lessons from observations', new Error('no usable model answer; they wait'));
    const { store_error: notStored } = result.autoExtractPromotion.rejected;
    if (notStored > 0)
      failed('3b', 'lessons from observations', new Error(`${notStored} not stored; they wait`));
  } catch (err) {
    failed('3b', 'promotion fulfillment', err);
  }

  if (await halt('4')) return result;

  // Step 4: Contradiction detection
  try {
    const { detectContradictions } = await import('./brain-consolidator.js');
    const run = await detectContradictions(projectRoot);
    result.contradictions = run.contradictions.length;
    // T13060: pairs penalised this run (each once) and the rollback receipt.
    result.contradictionPenalties = {
      penalised: run.penalised.map((p) => ({
        table: p.table,
        entryAId: p.entryAId,
        entryBId: p.entryBId,
        contradictedId: p.contradictedId,
        qualityBefore: p.qualityBefore,
        qualityAfter: p.qualityAfter,
      })),
      ...(run.receiptPath ? { receiptPath: run.receiptPath } : {}),
    };
  } catch (err) {
    failed('4', 'contradiction detection', err);
  }

  if (await halt('4b')) return result;

  // Step 4b: Pattern near-duplicate dedup (T1896)
  // Collapse rows with identical normalized title + same peer_id within a 1hr window;
  // duplicates are invalidated, never deleted (T13062).
  try {
    const { dedupePatterns } = await import('./brain-consolidator.js');
    await ending(async (maxRows) => {
      const dedup = await dedupePatterns(projectRoot, undefined, maxRows);
      result.patternDeduped = dedup.invalidated;
      if (dedup.receipt) result.patternDedupReceipt = dedup.receipt;
      return dedup.invalidated;
    });
  } catch (err) {
    failed('4b', 'pattern dedup', err);
  }

  if (await halt('5')) return result;

  // Step 5: Soft eviction of low-quality medium-term entries
  try {
    await ending(async (maxRows) => {
      const soft = await softEvictLowQualityMedium(projectRoot, maxRows);
      result.softEvicted = soft.evicted.length;
      if (soft.receiptPath) result.softEvictReceipt = soft.receiptPath;
      return soft.evicted.length;
    });
  } catch (err) {
    failed('5', 'soft eviction', err);
  }

  if (await halt('6')) return result;

  // Step 6: Graph edge strengthening
  try {
    const strengthened = await strengthenCoRetrievedEdges(projectRoot, options.shouldStop);
    result.edgesStrengthened = strengthened;
  } catch (err) {
    failed('6', 'edge strengthening', err);
  }

  if (await halt('6b')) return result;

  // Step 6b: NEXUS edge plasticity — co-access strengthening (T998)
  // Extracts co-retrieved node pairs from brain_retrieval_log and strengthens
  // the corresponding nexus_relations edges (Hebbian "fire together wire together").
  // Runs after Step 6 (BRAIN graph edge strengthening) so the two passes are
  // complementary: Step 6 strengthens brain_page_edges, Step 6b nexus_relations.
  try {
    const { extractNexusPairsFromRetrievalLog, strengthenNexusCoAccess } = await import(
      './nexus-plasticity.js'
    );
    const nexusPairs = await extractNexusPairsFromRetrievalLog(projectRoot);
    if (nexusPairs.length > 0) {
      const nexusResult = await strengthenNexusCoAccess(nexusPairs);
      result.nexusEdgesStrengthened = nexusResult.strengthened;
    } else {
      result.nexusEdgesStrengthened = 0;
    }
  } catch (err) {
    failed('6b', 'nexus plasticity', err);
    result.nexusEdgesStrengthened = 0;
  }

  if (await halt('6c')) return result;

  // Step 6c: Plasticity decay (T1072)
  // Applies time-based weight reduction to nexus_relations edges based on
  // the plasticity half-life. Edges unused for the half-life period see their
  // weight halved. This implements the "cold symbol" detection mechanism that
  // identifies code that has become less relevant over time.
  try {
    // nexus.db is global (resolved via getCleoHome()), not per-project. A
    // multi-store caller runs this once per pass itself (T14749).
    if (options.includeGlobalSteps !== false) {
      const { applyPlasticityDecay } = await import('./nexus-plasticity.js');
      const decayResult = await applyPlasticityDecay();
      result.nexusEdgesDecayed = decayResult.updated;
    }
  } catch (err) {
    failed('6c', 'plasticity decay', err);
  }

  if (await halt('7')) return result;

  // Step 7: Fold old observations that say the same (T15928)
  try {
    await ending(async (maxRows) => {
      const folded = await consolidateMemories(projectRoot, { olderThanDays: 30, maxRows });
      result.deduplicated += folded.archived;
      return folded.archived;
    });
  } catch (err) {
    failed('7', 'fold of equal observations', err);
  }

  if (await halt('8')) return result;

  // Step 8: Link memory nodes to code graph (graph-memory-bridge, T555)
  // Scans brain entries for entity references and creates code_reference
  // edges connecting memory to nexus-indexed symbols.
  try {
    const { autoLinkMemories } = await import('./graph-memory-bridge.js');
    const bridgeResult = await autoLinkMemories(projectRoot, options.shouldStop);
    result.graphLinksCreated = bridgeResult.linked;
  } catch (err) {
    failed('8', 'graph memory bridge', err);
  }

  if (await halt('9a')) return result;

  // Step 9a: R-STDP reward backfill (T681)
  // Derives reward_signal for brain_retrieval_log rows from task outcomes in tasks.db.
  // Runs BEFORE Step 9b so that STDP can read reward signals during Δw computation.
  // No-op when sessionId is null (no task correlation available) or synthetic session.
  try {
    const { backfillRewardSignals } = await import('./brain-stdp.js');
    const rewardResult = await backfillRewardSignals(projectRoot, sessionId ?? null);
    result.rewardBackfilled = rewardResult;
  } catch (err) {
    failed('9a', 'reward backfill', err);
  }

  if (await halt('9a.5')) return result;

  // Step 9a.5: Outcome correlation — quality feedback loop (T994)
  // Applies +0.05/-0.05 quality adjustments based on brain_usage_log outcomes,
  // and flags stale zero-citation entries as prune candidates.
  // Runs AFTER Step 9a (reward backfill) so that any task outcomes just labeled
  // are visible to correlateOutcomes during this run.
  // The setImmediate fire-and-forget in task-hooks.ts remains as defense-in-depth.
  try {
    const { correlateOutcomes } = await import('./quality-feedback.js');
    const correlateResult = await correlateOutcomes(projectRoot);
    result.outcomeCorrelation = {
      boosted: correlateResult.boosted,
      penalized: correlateResult.penalized,
      flaggedForPruning: correlateResult.flaggedForPruning,
    };
  } catch (err) {
    failed('9a.5', 'outcome correlation', err);
  }

  if (await halt('9b')) return result;

  // Step 9b: STDP timing-dependent plasticity (T626 phase 5)
  // Refines co_retrieved edge weights using retrieval temporal order.
  // Runs after Hebbian strengthening (step 6) and reward backfill (step 9a).
  // T714: Minimum-pair gate — skip if fewer than 2 new retrievals since last event.
  try {
    const { applyStdpPlasticity, shouldRunPlasticity } = await import('./brain-stdp.js');
    const shouldRun =
      options.learnWeights === true &&
      (await shouldRunPlasticity(projectRoot, sessionId ?? null, 2));
    if (shouldRun) {
      const stdpResult = await applyStdpPlasticity(projectRoot, {
        shouldStop: options.shouldStop,
      });
      result.stdpPlasticity = stdpResult;
    } else {
      // Gate blocked execution — default result
      result.stdpPlasticity = {
        ltpEvents: 0,
        ltdEvents: 0,
        edgesCreated: 0,
        pairsExamined: 0,
      };
    }
  } catch (err) {
    failed('9b', 'STDP plasticity', err);
  }

  if (await halt('9c')) return result;

  // Step 9c: Homeostatic decay — synaptic scaling + pruning (T690)
  // Applies exponential weight decay to hebbian/stdp edges idle beyond grace period.
  // Edges whose post-decay weight falls below min_weight=0.05 drop to weight 0
  // (kept, never deleted — T13062).
  // Runs AFTER Step 9b so that fresh LTP events are never immediately decayed.
  try {
    if (options.learnWeights === true) {
      const { applyHomeostaticDecay } = await import('./brain-stdp.js');
      result.homeostaticDecay = await applyHomeostaticDecay(projectRoot, {
        shouldStop: options.shouldStop,
      });
    }
  } catch (err) {
    failed('9c', 'homeostatic decay', err);
  }

  if (await halt('9d')) return result;

  // Step 9d: History retention report — brain_plasticity_events + brain_weight_history (T10348)
  // The T10301 RCA saw these append-only logs grow 19K → 3.57M rows in 19 days.
  // The dream cycle makes only reversible changes (D11255, T13062), so this step
  // is a dry run: it counts what `cleo brain compact --apply` would purge.
  // Best-effort — never blocks the pipeline.
  try {
    const { pruneStaleHistory } = await import('./brain-stdp.js');
    const retentionResult = await pruneStaleHistory(projectRoot, { dryRun: true });
    result.historyRetention = retentionResult;
  } catch (err) {
    failed('9d', 'history retention', err);
  }

  if (await halt('9f')) return result;

  // Step 9f: Prune sweep — invalidate prune candidates (T995 · T13062)
  // Sets invalid_at on rows satisfying ALL: prune_candidate=1 AND quality_score<0.2
  // AND citation_count=0 AND age>30d; never deletes. Runs BEFORE Step 9e so that
  // the consolidation event log captures the sweep result and its receipt.
  // Best-effort — never blocks.
  try {
    const { runPruneSweep } = await import('./brain-maintenance.js');
    await ending(async (maxRows) => {
      result.pruneSweep = await runPruneSweep(projectRoot, { dryRun: false, atMost: maxRows });
      return result.pruneSweep.invalidated;
    });
  } catch (err) {
    failed('9f', 'prune sweep', err);
  }

  if (await halt('9g')) return result;

  // Step 9g: Tier-2 attention consolidation — review the brain_attention
  // working-memory buffer (T11382 · Epic T11289 · Saga T11283).
  //
  // The dream-cycle reviews every live jot, applies one promote|keep|discard
  // verdict from the SAME composite 6-signal scorer used for observations,
  // promotes salient entries to durable memory via the sticky-convert conduit
  // (carrying scope provenance so cross-agent leakage cannot occur), and sweeps
  // noise/expired entries via the homeostatic decay sweep. Runs BEFORE Step 9e
  // so the consolidation event log captures the Tier-2 outcome in
  // step_results_json. Best-effort — never blocks the pipeline.
  try {
    const { consolidateAttention } = await import('./attention-consolidate.js');
    const attentionResult = await consolidateAttention(projectRoot);
    result.attentionConsolidation = {
      reviewed: attentionResult.reviewed,
      promoted: attentionResult.promoted,
      kept: attentionResult.kept,
      discarded: attentionResult.discarded,
    };
  } catch (err) {
    failed('9g', 'attention consolidation', err);
  }

  if (await halt('9e')) return result;

  // Step 9e: Log this consolidation run to brain_consolidation_events (T694)
  // Runs AFTER Step 9f so the event JSON includes the sweep result.
  await recordConsolidation(projectRoot, sessionId, trigger, result, consolidationStartMs, true);

  if (await halt('10')) return result;

  // Step 10: LLM-driven sleep consolidation (T734)
  // Runs the 4-step LLM pipeline: merge duplicates, prune stale, strengthen
  // patterns, generate insights. Enabled by default. With no model answer the
  // run is degraded: merge keeps both rows; for stale memories see Step 3 (T16870). Never blocks or throws,
  // except a SleepMergeAbortedError (T14653).
  try {
    const { runSleepConsolidation } = await import('./sleep-consolidation.js');
    const sleepResult = await runSleepConsolidation(
      projectRoot,
      undefined,
      options.callModels !== false,
      mayEnd,
      { pruneStale: modelPrune, calls: modelCalls },
    );
    for (const { step, error } of sleepResult.failedSteps ?? []) {
      result.failedSteps ??= [];
      result.failedSteps.push({ step: '10', what: step, error });
    }
    result.sleepConsolidation = {
      ran: sleepResult.ran,
      degraded: sleepResult.degraded,
      pruneDegraded: sleepResult.pruneStale.degraded === true,
      mergeDegraded: sleepResult.mergeDuplicates.degraded === true,
      merged: sleepResult.mergeDuplicates.merged,
      mergeFailed: sleepResult.mergeDuplicates.failed ?? 0,
      mergeSkipped: sleepResult.mergeDuplicates.skipped ?? 0,
      ...(sleepResult.mergeDuplicates.error !== undefined
        ? { mergeError: sleepResult.mergeDuplicates.error }
        : {}),
      pruned: sleepResult.pruneStale.pruned,
      ...(sleepResult.pruneStale.decidedBy && {
        pruneDecidedBy: sleepResult.pruneStale.decidedBy,
      }),
      patternsGenerated: sleepResult.strengthenPatterns.patternsGenerated,
      insightsStored: sleepResult.generateInsights.insightsStored,
    };
    if (sleepResult.ran) {
      // Roll up LLM-generated summaries into the top-level summariesGenerated
      // counter so that `cleo memory dream` output shows non-zero "Summaries gen"
      // when the LLM pipeline produced any.
      result.summariesGenerated +=
        sleepResult.strengthenPatterns.patternsGenerated +
        sleepResult.generateInsights.insightsStored;
    }
    // What became of the candidates, as it was (T16870): the merge keeps both rows without an answer;
    // the stale memories depend on who decided.
    const stale = {
      model: '',
      rule: 'no model to ask, so the rule decided which stale memories end',
      nobody: 'no usable model answer, so no stale memory was ended',
    }[sleepResult.pruneStale.decidedBy ?? 'model'];
    const merge = sleepResult.mergeDuplicates.degraded
      ? 'no usable model answer, so every near-duplicate was kept'
      : '';
    const sleepNotice = !sleepResult.ran
      ? 'skipped (disabled)'
      : [sleepResult.degraded ? 'degraded: no usable model answer at all' : '', stale, merge]
          .filter(Boolean)
          .join('; ') || null;
    if (sleepNotice !== null) {
      console.warn(`[consolidation] Step 10 sleep consolidation ${sleepNotice}`);
    }
  } catch (err) {
    // A caller transaction holds a failed merge's partial writes: propagate
    // so it is rolled back, never committed (T14653).
    const { SleepMergeAbortedError } = await import('./sleep-consolidation.js');
    if (err instanceof SleepMergeAbortedError) throw err;
    failed('10', 'sleep consolidation', err);
  }

  return result;
}

// ============================================================================
// Promotion Log Fulfillment (Step 3b — T1903)
// ============================================================================

/**
 * Fulfill pending entries in brain_promotion_log by inserting them into
 * brain_learnings or brain_patterns.
 *
 * `promoteObservationsToTyped` only writes audit rows to brain_promotion_log.
 * This step reads the pending ones and makes the lessons and patterns.
 *
 * Idempotent: an entry that is done carries `fulfilled` in its rationale and is
 * skipped. The text of a lesson is noted there before the lesson is made, so a
 * run after one that was killed finds the same text and makes none twice.
 *
 * @param projectRoot - Project root for brain.db resolution
 * @param distil - Takes the lasting lesson out of each observation (T16912): see
 *   {@link distilLessons}. Without an answer the entries wait for the next run.
 * @returns AutoExtractMetrics describing what happened
 *
 * @task T1903
 */
export async function fulfillPromotionLog(
  projectRoot: string,
  distil: (texts: PromotedText[]) => ReturnType<typeof distilLessons>,
): Promise<AutoExtractMetrics> {
  const metrics: AutoExtractMetrics = {
    invocations: 0,
    candidates: 0,
    promoted: 0,
    merged: 0,
    waiting: 0,
    rejected: {
      already_fulfilled: 0,
      store_error: 0,
      no_narrative: 0,
      no_lesson: 0,
      dedup_hash: 0,
      other: 0,
    },
  };

  const { getBrainDb, getBrainNativeDb } = await import('../store/memory-sqlite.js');
  await getBrainDb(projectRoot);
  const nativeDb = getBrainNativeDb(projectRoot);
  if (!nativeDb) return metrics;

  interface PromotionLogRow {
    id: string;
    observation_id: string;
    to_tier: string;
    score: number;
    text: string | null;
  }

  const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const pending = typedAll<PromotionLogRow>(
    nativeDb.prepare(`
      SELECT id, observation_id, to_tier, score, json_extract(rationale_json, '$.text') AS text
      FROM main.brain_promotion_log
      WHERE ${WAITING}
      ORDER BY score DESC, id
      LIMIT ${PROMOTIONS_PER_RUN}
    `),
  );
  const note = nativeDb.prepare(
    `UPDATE brain_promotion_log
     SET rationale_json = json_set(COALESCE(rationale_json, '{}'), ?, json(?)) WHERE id = ?`,
  );
  const fulfil = (id: string, how: string): void =>
    void note.run('$.fulfilled', JSON.stringify({ at: now, note: how }), id);

  metrics.invocations = pending.length;

  if (pending.length === 0) return metrics;

  // Fetch observation rows for all pending log entries in one query
  const obsIds = pending.map((r) => r.observation_id);
  const placeholders = obsIds.map(() => '?').join(', ');

  interface ObsDetailRow {
    id: string;
    type: string;
    title: string;
    narrative: string | null;
    created_at: string;
    citation_count: number;
  }

  const obsMap = new Map<string, ObsDetailRow>();
  const rows = typedAll<ObsDetailRow>(
    nativeDb.prepare(
      `SELECT id, type, title, narrative, created_at, citation_count
       FROM brain_observations
       WHERE id IN (${placeholders})${memoryEligibilityClause('observations')}`,
    ),
    ...obsIds,
  );
  for (const row of rows) obsMap.set(row.id, row);

  const open: PromotionLogRow[] = [];
  const ask: PromotedText[] = [];
  for (const logRow of pending) {
    const obs = obsMap.get(logRow.observation_id);
    const text = (obs?.narrative ?? obs?.title)?.trim();
    if (!obs) {
      metrics.rejected.other++;
      fulfil(logRow.id, 'observation-ended');
    } else if (!text) {
      metrics.rejected.no_narrative++;
      fulfil(logRow.id, 'no-narrative');
    } else {
      open.push(logRow);
      if (logRow.text === null)
        ask.push({ id: obs.id, kind: logRow.to_tier, date: obs.created_at.slice(0, 10), text });
    }
  }
  const lessons = ask.length > 0 ? await distil(ask) : new Map<string, string | null>();

  const { checkHashDedup } = await import('./extraction-gate.js');

  for (const logRow of open) {
    const obs = obsMap.get(logRow.observation_id)!;
    const content =
      logRow.text ?? (lessons instanceof Map ? lessons.get(logRow.observation_id) : undefined);
    if (content === undefined) {
      metrics.waiting++;
      continue;
    }
    if (content === null) {
      metrics.rejected.no_lesson++;
      fulfil(logRow.id, 'no-lesson');
      continue;
    }
    if (logRow.text === null) note.run('$.text', JSON.stringify(content), logRow.id);

    metrics.candidates++;

    // Hash dedup: skip if identical content already in the target table
    const targetTable =
      logRow.to_tier === 'pattern' ? ('brain_patterns' as const) : ('brain_learnings' as const);

    const dedupResult = await checkHashDedup(projectRoot, content, targetTable);
    if (dedupResult.matched) {
      metrics.rejected.dedup_hash++;
      fulfil(logRow.id, 'dedup-hash');
      continue;
    }

    // Store in the appropriate typed table
    try {
      let stored: boolean;
      if (logRow.to_tier === 'pattern') {
        const { storePattern } = await import('./patterns.js');
        const result = await storePattern(projectRoot, {
          type: 'workflow',
          pattern: content,
          context: obs.title,
          _skipGate: true,
        });
        stored = result.stored;
      } else {
        // learning (includes 'learning' and 'decision' → brain_learnings)
        const { storeLearning } = await import('./learnings.js');
        const result = await storeLearning(projectRoot, {
          insight: content,
          source: `promotion-log:${logRow.id}`,
          confidence: Math.min(logRow.score, 1.0),
          actionable: obs.type === 'bugfix' || obs.type === 'discovery',
          _skipGate: true,
        });
        stored = result.stored;
      }

      if (stored) metrics.promoted++;
      else metrics.merged++;

      fulfil(logRow.id, stored ? 'stored' : 'merged');
    } catch (err) {
      console.warn(`[consolidation] Step 3b: ${logRow.observation_id} was not stored:`, err);
      metrics.rejected.store_error++;
      // Do NOT mark as fulfilled so it can be retried
    }
  }

  return metrics;
}

// ============================================================================
// Deduplication (Step 1)
// ============================================================================

/**
 * Supersede exact duplicates (same `content_hash`) by their best copy.
 *
 * The higher-quality entry survives; each clone keeps its content and gains
 * `superseded_by` (the survivor) and `invalid_at`, and its citations move to
 * the survivor once. The run writes a rollback receipt (T13061).
 *
 * @param projectRoot - Project root for brain.db resolution
 * @param maxRows - Most clones to supersede; the rest waits for the next run
 * @returns Count of merged/evicted duplicate entries
 */
export async function deduplicateByEmbedding(
  projectRoot: string,
  maxRows?: number,
): Promise<number> {
  const { getBrainDb, getBrainNativeDb } = await import('../store/memory-sqlite.js');
  await getBrainDb(projectRoot);
  const nativeDb = getBrainNativeDb(projectRoot);
  if (!nativeDb) return 0;

  // Exact content-hash dedup (always runs — fast, no embedding needed).
  // Within a hash group the best row survives; ties break on id so the
  // survivor is stable across runs and devices.
  interface DupRow {
    id: string;
    content_hash: string;
    verified: number | null;
    peer_id: string;
    peer_scope: string;
  }
  const dupes = typedAll<DupRow>(
    nativeDb.prepare(`
      SELECT id, content_hash, verified, peer_id, peer_scope
      FROM brain_observations
      WHERE content_hash IN (
          SELECT content_hash FROM brain_observations
          WHERE content_hash IS NOT NULL AND invalid_at IS NULL AND superseded_by IS NULL
          GROUP BY content_hash HAVING COUNT(*) > 1
        )
        AND invalid_at IS NULL
        AND superseded_by IS NULL
      ORDER BY content_hash, peer_id, peer_scope, COALESCE(verified, 0) DESC, quality_score DESC, citation_count DESC, id
    `),
  );

  // T13061: each clone is superseded by its group's survivor (content
  // unchanged, citations moved once) under a rollback receipt.
  const links: Array<{ id: string; survivorId: string }> = [];
  let survivor: DupRow | undefined;
  for (const row of dupes) {
    // Search filters on the peer, so each peer keeps its own copy (T15928).
    if (
      survivor?.content_hash === row.content_hash &&
      survivor.peer_id === row.peer_id &&
      survivor.peer_scope === row.peer_scope
    ) {
      // T15928: a verified copy is never hidden.
      if (!row.verified) links.push({ id: row.id, survivorId: survivor.id });
    } else {
      survivor = row;
    }
  }
  links.splice(maxRows ?? links.length);
  if (links.length === 0) return 0;

  const supersededAt = new Date().toISOString().replace('T', ' ').slice(0, 23);
  const { defaultSupersedeReceiptPath, supersedeWithReceipt } = await import(
    './observation-supersede.js'
  );
  const receipt = await supersedeWithReceipt(nativeDb, {
    kind: 'dedup',
    supersededAt,
    links,
    created: [],
    receiptPath: defaultSupersedeReceiptPath(projectRoot, 'dedup', supersededAt),
  });
  return receipt.applied?.length ?? 0;
}

// ============================================================================
// Quality Recompute (Step 2)
// ============================================================================

/**
 * Dream Step 2: recompute the quality score of every live entry with a dynamic
 * input (a citation or used-in-task feedback) from its stored inputs (T13059).
 *
 * Delegates to `recomputeDerivedQualities` (memory/quality-recompute), the same pass outcome
 * correlation (Step 9a.5) runs: the score is a pure function of the row's
 * content, `source_confidence`, `memory_tier`, `citation_count`, age,
 * `verified`, its `brain_usage_log` feedback and its recorded, non-reversed
 * contradiction penalties. It never builds on the stored score, and a row is
 * written only when its score changes, so a second run writes nothing.
 *
 * @param projectRoot - Project root for brain.db resolution
 * @param nowMs - Reference time in epoch milliseconds (defaults to now)
 * @returns Count of entries whose score changed
 */
export async function recomputeQualityScores(
  projectRoot: string,
  nowMs: number = Date.now(),
): Promise<number> {
  const { getBrainDb, getBrainNativeDb } = await import('../store/memory-sqlite.js');
  await getBrainDb(projectRoot);
  const nativeDb = getBrainNativeDb(projectRoot);
  if (!nativeDb) return 0;
  const { recomputeDerivedQualities } = await import('./quality-recompute.js');
  return recomputeDerivedQualities(nativeDb, nowMs).updated;
}

// ============================================================================
// Soft Eviction of Low-Quality Medium-Term Entries (Step 5)
// ============================================================================

/**
 * Soft-evict medium-term entries that have decayed below quality threshold:
 * quality < 0.30 and age > 30 days, never a decision or a verified entry, at
 * most a capped number a run and under a receipt (T15929).
 *
 * @param projectRoot - Project root for brain.db resolution
 * @param maxRows - Most entries to evict, when that is less than the cap of the step
 * @returns The evicted entries and the receipt
 */
async function softEvictLowQualityMedium(
  projectRoot: string,
  maxRows: number,
): Promise<EvictionResult> {
  const { getBrainDb, getBrainNativeDb } = await import('../store/memory-sqlite.js');
  await getBrainDb(projectRoot);
  const nativeDb = getBrainNativeDb(projectRoot);
  if (!nativeDb) return { evicted: [], qualifying: 0 };
  const { evictStaleMemories } = await import('./stale-eviction.js');
  return evictStaleMemories(nativeDb, projectRoot, 'medium', { maxRows });
}

// ============================================================================
// Graph Edge Strengthening (Step 6)
// ============================================================================

/**
 * Strengthen edges between frequently co-retrieved brain graph nodes.
 *
 * Queries the brain_retrieval_log table (if it exists) to find pairs of
 * entries that were returned together frequently (>= 3 times in the last
 * 30 days). For each qualifying pair, increments the edge weight by 0.1
 * (capped at 1.0) in brain_page_edges.
 *
 * Gracefully no-ops when brain_retrieval_log does not yet exist.
 *
 * @param projectRoot - Project root for brain.db resolution
 * @returns Count of edges strengthened
 */
/**
 * Parse entry_ids which may be either JSON array or comma-separated string (BUG-2 fix).
 *
 * @param raw - Raw entry_ids value from brain_retrieval_log
 * @returns Parsed array of entry IDs, or empty array if parse fails
 */
function parseEntryIds(raw: string): string[] {
  const trimmed = raw.trim();
  // Try JSON array first
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as string[];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  // Fall back to comma-separated (legacy format from pre-migration data)
  return trimmed
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

async function strengthenCoRetrievedEdges(
  projectRoot: string,
  shouldStop?: () => string | null,
): Promise<number> {
  const { getBrainDb, getBrainNativeDb } = await import('../store/memory-sqlite.js');
  await getBrainDb(projectRoot);
  const nativeDb = getBrainNativeDb(projectRoot);
  if (!nativeDb) return 0;

  // Check if retrieval log table exists
  try {
    nativeDb.prepare('SELECT 1 FROM main.brain_retrieval_log LIMIT 1').get();
  } catch (err) {
    swallowed('brain-lifecycle.strengthenCoRetrievedEdges', err);
    // Table doesn't exist yet — nothing to do
    return 0;
  }

  const age30d = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
    .toISOString()
    .replace('T', ' ')
    .slice(0, 19);
  const now = new Date().toISOString().replace('T', ' ').slice(0, 19);

  interface LogRow {
    id: number;
    entry_ids: string;
    query: string;
  }
  /** Every pair of a retrieval once, in canonical order. */
  const pairsOf = (row: LogRow): string[] => {
    // BUG-2 fix: handle both JSON array and comma-separated formats
    const ids = [...new Set(parseEntryIds(row.entry_ids).flatMap((id) => nodeOf(id) ?? []))].sort();
    return ids.flatMap((a, i) => ids.slice(i + 1).map((b) => `${a}|${b}`));
  };

  const { countedRetrievals, PLASTICITY_MARKS, plasticityBatches } = await import(
    './plasticity-pass.js'
  );
  const { entryNodes, ownRetrievalsSql } = await import('./learned-links.js');
  const own = ownRetrievalsSql(nativeDb); // T16863: the other computers count theirs
  const { nodeOf } = entryNodes(nativeDb); // T16895: no link to an entry without a node
  // T16864: only retrievals not counted yet make a pair grow, the oldest of them first. What is over
  // the limit waits for the next pass.
  const batches = plasticityBatches(nativeDb, { mark: PLASTICITY_MARKS.hebbian, shouldStop });
  const fresh = typedAll<LogRow>(
    nativeDb.prepare(
      `SELECT id, entry_ids, query FROM main.brain_retrieval_log
       WHERE id > ? AND created_at >= ?${own} ORDER BY id LIMIT 1000`,
    ),
    countedRetrievals(nativeDb, 'hebbian').id,
    age30d,
  );
  if (fresh.length === 0) return 0;

  // The distinct queries of the last 30 days that brought each of these pairs.
  const queriesOf = new Map<string, Set<string>>();
  for (const row of fresh) for (const pair of pairsOf(row)) queriesOf.set(pair, new Set());
  for (const row of typedAll<LogRow>(
    nativeDb.prepare(
      `SELECT id, entry_ids, query FROM main.brain_retrieval_log
       WHERE id <= ? AND created_at >= ?${own}`,
    ),
    fresh[fresh.length - 1]!.id,
    age30d,
  ))
    for (const pair of pairsOf(row)) queriesOf.get(pair)?.add(row.query);

  // Update an existing edge — plasticity_class='hebbian' (T693). A row Step 9c pruned (weight 0,
  // kept since T13062) is revived as if freshly inserted: weight 0.3 and no reinforcement
  // timestamp, so the next 9c pass does not decay it from its stale timestamp and prune it again
  // (one more `prune` history row per run). SET reads the old row.
  const update = nativeDb.prepare(`
    UPDATE brain_page_edges
    SET weight = CASE WHEN weight <= 0 THEN 0.3 ELSE MIN(1.0, weight + 0.1) END,
        last_reinforced_at = CASE WHEN weight <= 0 THEN NULL ELSE last_reinforced_at END,
        plasticity_class = 'hebbian'
    WHERE from_id = ? AND to_id = ? AND edge_type = ?
  `);
  const insert = nativeDb.prepare(`
    INSERT OR IGNORE INTO brain_page_edges
      (from_id, to_id, edge_type, weight, provenance, plasticity_class, created_at)
    VALUES (?, ?, ?, 0.3, 'consolidation:co-retrieval', 'hebbian', ?)
  `);

  let strengthened = 0;
  const grown = new Set<string>();
  try {
    for (const row of fresh) {
      // A retrieval and its mark go into one transaction; it names few entries, so it is short.
      if (batches.due() && !(await batches.next())) return strengthened;
      for (const pair of pairsOf(row)) {
        if (grown.has(pair) || (queriesOf.get(pair)?.size ?? 0) < 3) continue;
        grown.add(pair); // once in a pass
        const [fromId, toId] = pair.split('|');
        if (!fromId || !toId) continue;
        const edge = [fromId, toId, EDGE_TYPES.CO_RETRIEVED] as const;
        if (Number(update.run(...edge).changes) === 0) insert.run(...edge, now);
        strengthened++;
      }
      batches.at(String(row.id));
    }
    batches.close();
  } catch (err) {
    batches.undo();
    throw err;
  }

  return strengthened;
}

/**
 * Test export of strengthenCoRetrievedEdges for vitest (T790).
 * @internal for testing only
 */
export const strengthenCoRetrievedEdgesForTest = strengthenCoRetrievedEdges;
