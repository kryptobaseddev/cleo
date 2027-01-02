/**
 * Brain Consolidator — contradiction detection for the CLEO BRAIN memory system.
 *
 * Implements heuristic contradiction detection based on keyword polarity flip.
 * No LLM required — uses negation markers to identify entries that assert
 * opposing claims about the same subject.
 *
 * When a contradiction is detected for a pair not yet recorded (T13060):
 *   1. A 'contradicts' edge is created in brain_page_edges (both directions);
 *      the edges record the pair, so its penalty applies once.
 *   2. The lower-quality entry's qualityScore is reduced by 0.15.
 *   Both happen in one transaction under a rollback receipt
 *   (memory/contradiction-penalty.ts).
 *
 * All operations are BEST-EFFORT — failures never crash the consolidator.
 *
 * @task T549 Wave 3-C
 * @epic T549
 */

import type { ContradictionPenalty, ContradictionPenaltyTable } from '../store/memory-accessor.js';
import { getBrainDb, getBrainNativeDb } from '../store/memory-sqlite.js';
import { typedAll } from '../store/typed-query.js';
import type { PruneSweepReceipt } from './brain-maintenance.js';

// ============================================================================
// Types
// ============================================================================

/** A detected contradiction between two memory entries. */
export interface ContradictionResult {
  /** ID of the first entry in the contradiction pair. */
  entryAId: string;
  /** ID of the second entry in the contradiction pair. */
  entryBId: string;
  /** Which entry was considered the "contradicted" one (lower quality). */
  contradictedId: string;
  /** Table name where the entries live. */
  table: ContradictionPenaltyTable;
  /** Shared keywords that connected the two entries. */
  sharedKeywords: string[];
  /** Negation markers found in one of the entries. */
  negationMarkers: string[];
  /** True when this run penalised the pair; false when an earlier run had (T13060). */
  penalised: boolean;
}

// ============================================================================
// Constants
// ============================================================================

/** Text column scanned per table. */
const TEXT_COLUMNS: Record<ContradictionPenaltyTable, string> = {
  brain_observations: 'narrative',
  brain_learnings: 'insight',
  brain_patterns: 'pattern',
  brain_decisions: 'decision',
};

/** Minimum number of shared keywords to consider two entries related. */
const MIN_SHARED_KEYWORDS = 3;

/**
 * Negation markers that, when present in one entry but not the other,
 * indicate a potential contradiction.
 */
const NEGATION_MARKERS = [
  'not',
  'never',
  'deprecated',
  'removed',
  'replaced',
  'avoid',
  'no longer',
  'do not',
  "don't",
  'disabled',
  'deleted',
  'dropped',
  'broken',
  'invalid',
  'obsolete',
  'reverted',
  'undone',
  'superseded',
] as const;

/** Stop words excluded from keyword extraction (matches brain-lifecycle stop words). */
const STOP_WORDS = new Set([
  'the',
  'a',
  'an',
  'is',
  'are',
  'was',
  'were',
  'be',
  'been',
  'being',
  'have',
  'has',
  'had',
  'do',
  'does',
  'did',
  'will',
  'would',
  'could',
  'should',
  'may',
  'might',
  'shall',
  'can',
  'to',
  'of',
  'in',
  'for',
  'on',
  'with',
  'at',
  'by',
  'from',
  'as',
  'into',
  'through',
  'and',
  'but',
  'or',
  'nor',
  'so',
  'yet',
  'this',
  'that',
  'these',
  'those',
  'it',
  'its',
  'not',
  'no',
]);

// ============================================================================
// Helpers
// ============================================================================

/**
 * Extract significant keywords from text for overlap comparison.
 * Filters stop words and tokens shorter than 4 characters.
 */
function extractKeywords(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9\s\-_]/g, ' ')
    .split(/\s+/);
  const keywords = new Set<string>();
  for (const w of words) {
    if (w.length >= 4 && !STOP_WORDS.has(w)) {
      keywords.add(w);
    }
  }
  return keywords;
}

/**
 * Find negation markers present in the text.
 */
function findNegationMarkers(text: string): string[] {
  const lower = text.toLowerCase();
  return NEGATION_MARKERS.filter((marker) => lower.includes(marker));
}

/**
 * Return the intersection of two keyword sets.
 */
function keywordIntersection(a: Set<string>, b: Set<string>): string[] {
  const result: string[] = [];
  for (const w of a) {
    if (b.has(w)) result.push(w);
  }
  return result;
}

// ============================================================================
// Row types for raw SQL queries
// ============================================================================

interface EntryRow {
  id: string;
  text: string;
  quality_score: number | null;
  updated_at: string | null;
}

// ============================================================================
// Main Export
// ============================================================================

/** Outcome of one contradiction scan (T13060). */
export interface ContradictionRun {
  /** Every contradicting pair found, penalised now or by an earlier run. */
  contradictions: ContradictionResult[];
  /** Pairs penalised by this run, with both ids and quality before and after. */
  penalised: ContradictionPenalty[];
  /** Rollback receipt, when this run penalised anything. */
  receiptPath?: string;
}

/**
 * Detect contradiction pairs across all verified memory entries.
 *
 * For each verified entry:
 *   1. Find entries with >= MIN_SHARED_KEYWORDS shared keywords.
 *   2. Check for negation markers in one but not the other.
 *   3. A pair not yet recorded is penalised once (T13060): it gains two
 *      'contradicts' graph edges and the contradicted (lower quality) entry
 *      loses `CONTRADICTION_PENALTY` (0.15) quality, under a rollback receipt
 *      (`cleo memory contradiction-rollback`). A recorded pair is reported
 *      but never penalised again.
 *
 * Only considers entries where invalid_at IS NULL (currently valid).
 * Short-circuits after 50 contradiction pairs to limit consolidation cost.
 *
 * @param projectRoot - Project root directory for brain.db resolution
 * @returns The pairs found, the penalties this run applied and its receipt
 */
export async function detectContradictions(projectRoot: string): Promise<ContradictionRun> {
  await getBrainDb(projectRoot);
  const nativeDb = getBrainNativeDb(projectRoot);
  if (!nativeDb) return { contradictions: [], penalised: [] };

  // Loaded on use: the memory barrel re-exports this module (startup graph, gate 39).
  const { CONTRADICTION_PENALTY_TABLES, hasContradictionEdgeNative } = await import(
    '../store/memory-accessor.js'
  );
  const {
    CONTRADICTION_PENALTY,
    defaultContradictionReceiptPath,
    penaliseContradictionsWithReceipt,
  } = await import('./contradiction-penalty.js');
  const { memoryEligibilityClause } = await import('./eligibility.js');

  const results: ContradictionResult[] = [];
  const planned: ContradictionPenalty[] = [];
  /** Quality and updated_at per entry as the plan leaves them. */
  const planState = new Map<string, { quality: number | null; updatedAt: string | null }>();
  const now = new Date().toISOString().replace('T', ' ').slice(0, 23);

  for (const table of CONTRADICTION_PENALTY_TABLES) {
    if (results.length >= 50) break;
    const textCol = TEXT_COLUMNS[table];

    let entries: EntryRow[] = [];
    try {
      // Only examine verified, valid entries for contradiction scanning
      entries = typedAll<EntryRow>(
        nativeDb.prepare(`
          SELECT id, COALESCE(${textCol}, '') AS text, quality_score, updated_at
          FROM ${table}
          WHERE verified = 1${memoryEligibilityClause(table)}
          LIMIT 200
        `),
      );
    } catch {
      // Table or column may not exist — best-effort
      continue;
    }

    if (entries.length < 2) continue;

    // Extract keywords for all entries up front
    const keywordMap = new Map<string, Set<string>>();
    const negationMap = new Map<string, string[]>();
    for (const entry of entries) {
      keywordMap.set(entry.id, extractKeywords(entry.text));
      negationMap.set(entry.id, findNegationMarkers(entry.text));
    }

    // Compare all pairs — O(n²) but capped at 200 entries (40k ops max)
    for (let i = 0; i < entries.length; i++) {
      if (results.length >= 50) break;
      const entryA = entries[i]!;
      const keywordsA = keywordMap.get(entryA.id)!;
      const negationsA = negationMap.get(entryA.id)!;

      for (let j = i + 1; j < entries.length; j++) {
        if (results.length >= 50) break;
        const entryB = entries[j]!;
        const keywordsB = keywordMap.get(entryB.id)!;
        const negationsB = negationMap.get(entryB.id)!;

        // Step 1: Need sufficient shared keywords to be "about the same thing"
        const shared = keywordIntersection(keywordsA, keywordsB);
        if (shared.length < MIN_SHARED_KEYWORDS) continue;

        // Step 2: Check for negation polarity flip — one entry negates the other
        // A contradiction occurs when one entry has negation markers that the other lacks
        const negationsOnlyInA = negationsA.filter((m) => !negationsB.includes(m));
        const negationsOnlyInB = negationsB.filter((m) => !negationsA.includes(m));
        const negationFlip = negationsOnlyInA.length > 0 || negationsOnlyInB.length > 0;

        if (!negationFlip) continue;

        // Found a contradiction pair
        const negMarkers = [...negationsOnlyInA, ...negationsOnlyInB];

        // The contradicted entry is the lower-quality one
        const qualA = entryA.quality_score ?? 0.5;
        const qualB = entryB.quality_score ?? 0.5;
        const contradicted = qualA <= qualB ? entryA : entryB;
        const nodeA = buildNodeId(table, entryA.id);
        const nodeB = buildNodeId(table, entryB.id);

        // Step 3: plan the penalty unless an earlier run recorded this pair (T13060)
        let penalised = false;
        try {
          penalised = !hasContradictionEdgeNative(nativeDb, nodeA, nodeB);
        } catch {
          /* graph table unavailable — penalise nothing (best-effort) */
        }
        if (penalised) {
          const state = planState.get(contradicted.id) ?? {
            quality: contradicted.quality_score,
            updatedAt: contradicted.updated_at,
          };
          const qualityAfter = Math.max(0, (state.quality ?? 0.5) - CONTRADICTION_PENALTY);
          planned.push({
            table,
            entryAId: entryA.id,
            entryBId: entryB.id,
            contradictedId: contradicted.id,
            nodeA,
            nodeB,
            qualityBefore: state.quality,
            qualityAfter,
            updatedAtBefore: state.updatedAt,
          });
          planState.set(contradicted.id, { quality: qualityAfter, updatedAt: now });
        }

        results.push({
          entryAId: entryA.id,
          entryBId: entryB.id,
          contradictedId: contradicted.id,
          table,
          sharedKeywords: shared.slice(0, 10),
          negationMarkers: negMarkers.slice(0, 5),
          penalised,
        });
      }
    }
  }

  if (planned.length === 0) return { contradictions: results, penalised: [] };

  // Step 4: apply the planned penalties once, under a rollback receipt (T13060)
  const receiptPath = defaultContradictionReceiptPath(projectRoot, now);
  const receipt = penaliseContradictionsWithReceipt(nativeDb, {
    penalisedAt: now,
    planned,
    receiptPath,
  });
  const applied = new Set((receipt.applied ?? []).map((p) => `${p.nodeA}|${p.nodeB}`));
  for (const result of results) {
    if (!result.penalised) continue;
    result.penalised = applied.has(
      `${buildNodeId(result.table, result.entryAId)}|${buildNodeId(result.table, result.entryBId)}`,
    );
  }
  return { contradictions: results, penalised: receipt.applied ?? [], receiptPath };
}

/**
 * Build the graph node ID for a given table + entry ID combination.
 * Mirrors the convention used in graph-auto-populate.ts.
 */
function buildNodeId(table: string, entryId: string): string {
  const typeMap: Record<string, string> = {
    brain_observations: 'observation',
    brain_learnings: 'learning',
    brain_patterns: 'pattern',
    brain_decisions: 'decision',
  };
  const type = typeMap[table] ?? 'entry';
  return `${type}:${entryId}`;
}

// ============================================================================
// T1896: Near-duplicate pattern deduplication
// ============================================================================

/** Result from a single dedup operation. */
interface PatternDedupGroup {
  /** ID of the canonical (oldest) row that was kept. */
  keptId: string;
  /** IDs of rows that were collapsed into the canonical row. */
  removedIds: string[];
  /** Normalized title shared by the group. */
  normalizedTitle: string;
}

/**
 * Normalize a pattern title for dedup comparison.
 * Lowercases, collapses whitespace, strips punctuation.
 */
function normalizePatternTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^\w\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Result of {@link dedupePatterns}: the count of duplicates invalidated and
 * the receipt of their ids (T13062).
 */
export interface PatternDedupResult {
  /** Duplicate rows given `invalid_at`. */
  invalidated: number;
  /**
   * Receipt of the invalidated rows (same shape as the Step 9f receipt);
   * absent when nothing was invalidated. Restore by clearing `invalid_at`
   * where it still equals `invalidatedAt`.
   */
  receipt?: PruneSweepReceipt;
}

/**
 * Collapse near-duplicate brain_patterns rows in a single consolidation pass.
 *
 * Two rows are considered near-duplicates when:
 *   - `normalize(pattern)` is identical
 *   - `peer_id` is the same
 *   - `created_at` values fall within a configurable time window (default: 3600s / 1hr)
 *
 * The oldest row (earliest `created_at`) is kept. All others are invalidated
 * (`invalid_at` set, never deleted — T13062) after their `occurrence_count` is
 * merged into the survivor and `last_seen_at` is updated to the most-recent
 * duplicate's timestamp.
 *
 * All operations run inside a single SQLite transaction — either everything
 * succeeds or nothing changes.
 *
 * @param projectRoot - Project root directory for brain.db resolution
 * @param windowSeconds - Max seconds between rows to consider them duplicates (default 3600)
 * @param maxRows - Most duplicates to invalidate; the rest waits for the next pass
 * @returns Duplicates invalidated, with the receipt of their ids
 *
 * @task T1896
 * @task T13062
 */
export async function dedupePatterns(
  projectRoot: string,
  windowSeconds = 3600,
  maxRows = Number.POSITIVE_INFINITY,
): Promise<PatternDedupResult> {
  await getBrainDb(projectRoot);
  const nativeDb = getBrainNativeDb(projectRoot);
  if (!nativeDb) return { invalidated: 0 };

  // Fetch all currently-valid patterns ordered by (peer_id, normalized title, created_at)
  type PatternRow = {
    id: string;
    pattern: string;
    peer_id: string;
    extracted_at: string;
    occurrence_count: number;
  };
  const rows = typedAll<PatternRow>(
    nativeDb.prepare(
      'SELECT id, pattern, peer_id, extracted_at, COALESCE(occurrence_count, 1) AS occurrence_count FROM brain_patterns WHERE invalid_at IS NULL ORDER BY peer_id, pattern, extracted_at ASC',
    ),
  );

  // Group rows by (peer_id, normalizedTitle)
  const groups = new Map<string, PatternRow[]>();
  for (const row of rows) {
    const key = `${row.peer_id}::${normalizePatternTitle(row.pattern)}`;
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }

  const dedupGroups: PatternDedupGroup[] = [];
  let left = maxRows;

  for (const group of groups.values()) {
    if (group.length < 2) continue;

    // Within each (peer_id, normalizedTitle) group, apply a sliding window:
    // any row whose created_at is within `windowSeconds` of the previous row
    // is considered a duplicate.
    const windows: PatternRow[][] = [];
    let current: PatternRow[] = [group[0]];

    for (let i = 1; i < group.length; i++) {
      const prev = current[current.length - 1];
      const prevMs = new Date(prev.extracted_at).getTime();
      const curMs = new Date(group[i].extracted_at).getTime();
      const diffSeconds = Math.abs(curMs - prevMs) / 1000;

      if (diffSeconds <= windowSeconds) {
        current.push(group[i]);
      } else {
        if (current.length >= 2) windows.push(current);
        current = [group[i]];
      }
    }
    if (current.length >= 2) windows.push(current);

    for (const window of windows) {
      // Oldest row (index 0, already sorted ASC) is the canonical survivor
      const keeper = window[0];
      // The newest go first: what stays is then still one window around the keeper (T16866).
      const duplicates = window.slice(Math.max(1, window.length - left));
      if (duplicates.length === 0) continue;
      left -= duplicates.length;
      dedupGroups.push({
        keptId: keeper.id,
        removedIds: duplicates.map((r) => r.id),
        normalizedTitle: normalizePatternTitle(keeper.pattern),
      });
    }
  }

  if (dedupGroups.length === 0) return { invalidated: 0 };

  // Apply dedup inside a single transaction
  const invalidatedIds: string[] = [];
  const invalidatedAt = new Date().toISOString();
  nativeDb.prepare('BEGIN').run();
  try {
    for (const dg of dedupGroups) {
      // Sum occurrence_count from all duplicates and update the keeper
      const dupRows = typedAll<PatternRow>(
        nativeDb.prepare(
          `SELECT id, pattern, peer_id, extracted_at, COALESCE(occurrence_count, 1) AS occurrence_count FROM brain_patterns WHERE id IN (${dg.removedIds.map(() => '?').join(',')})`,
        ),
        ...dg.removedIds,
      );

      const summedCount = dupRows.reduce((acc, r) => acc + r.occurrence_count, 0);
      const latestSeenAt = dupRows.reduce(
        (latest, r) => (r.extracted_at > latest ? r.extracted_at : latest),
        dupRows[0]?.extracted_at ?? '',
      );

      nativeDb
        .prepare(
          'UPDATE brain_patterns SET occurrence_count = occurrence_count + ?, last_seen_at = ? WHERE id = ?',
        )
        .run(summedCount, latestSeenAt, dg.keptId);

      for (const removedId of dg.removedIds) {
        const info = nativeDb
          .prepare('UPDATE brain_patterns SET invalid_at = ? WHERE id = ? AND invalid_at IS NULL')
          .run(invalidatedAt, removedId);
        if (Number(info.changes) > 0) invalidatedIds.push(removedId);
      }
    }
    nativeDb.prepare('COMMIT').run();
  } catch (err) {
    nativeDb.prepare('ROLLBACK').run();
    throw err;
  }

  return invalidatedIds.length === 0
    ? { invalidated: 0 }
    : {
        invalidated: invalidatedIds.length,
        receipt: { invalidatedAt, ids: { brain_patterns: invalidatedIds } },
      };
}
