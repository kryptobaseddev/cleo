/**
 * Extraction Gate — Verification layer before BRAIN memory storage.
 *
 * Wraps all memory writes with three ordered checks:
 *   A. Content-hash deduplication (always runs — fast, no embedding needed)
 *   C. Confidence threshold enforcement (before similarity outcomes)
 *   B. Similarity candidate discovery (runs when embedding is available; skipped for trusted sources)
 *
 * Explicit comparison trust bypasses Check B but still runs A and C.
 * Capture source labels alone never grant trust or stored owner verification.
 *
 * Design goals:
 * - Failed required checks reject storage rather than authorize unverified writes
 * - Degrade gracefully to hash-only dedup when embedding is unavailable
 * - Contradiction detection uses a polarity-flip heuristic (no LLM required)
 *
 * @task T549 Wave 2-A
 * @epic T549
 */

import { createHash } from 'node:crypto';
import { captureProjectScope, worktreeScope } from '../project-scope.js';
import { assertOperationWriteFence } from '../store/background-jobs.js';
import type {
  BrainCognitiveType,
  BrainMemoryTier,
  BrainSourceConfidence,
} from '../store/schema/memory-schema.js';
import { isEmbeddingAvailable, whyNoEmbedding } from './brain-embedding.js';
import { searchSimilarWithStatus } from './brain-similarity.js';
import { autoRowExclusionClause, memoryEligibilityClause } from './eligibility.js';
import { NORMALIZED_DUPLICATE } from './typed-store-error.js';

// ============================================================================
// Types
// ============================================================================

/**
 * A candidate memory entry produced by the extraction engine or supplied
 * directly by a trusted agent/owner.
 */
export interface MemoryCandidate {
  /** The main text content to store. */
  text: string;
  /** Human-readable label for the entry. Defaults to first 120 chars of text. */
  title?: string;
  /**
   * Cognitive type — determines which BRAIN table receives this entry.
   * Uses BRAIN_COGNITIVE_TYPES vocabulary (semantic/episodic/procedural).
   */
  memoryType: BrainCognitiveType;
  /** Storage tier — determines eviction policy. */
  tier: BrainMemoryTier;
  /**
   * Confidence 0.0–1.0.
   * Below MINIMUM_CONFIDENCE (0.40) returns pending without persisting an entry.
   */
  confidence: number;
  /** Source pipeline that produced this candidate. */
  source: 'transcript' | 'task-completion' | 'diff' | 'manual' | 'debrief';
  /** Session ID of the originating session (for graph linking). */
  sourceSessionId?: string;
  /**
   * Source reliability level for the memory entry.
   * Owner/task-outcome confidence retains the comparison bypass unless trusted is false.
   * This does not establish stored owner verification.
   */
  sourceConfidence?: BrainSourceConfidence;
  /**
   * When true, skip Check B (similarity/contradiction); A0, A and C still apply.
   * When false, run normal comparison even for owner/task-outcome sourceConfidence.
   * The capture source label does not set this flag.
   */
  trusted?: boolean;
  /**
   * The observation type the caller asked for, when it did. A `lesson`
   * deduplicates only against lessons, and any other observation only against
   * non-lessons, so a lesson is never merged into a plain observation with the
   * same text (T13989; the main brain matches type since T13988).
   */
  observationType?: string;
}

/** Result of passing a candidate through the verification gate. */
export interface GateResult {
  /** What the gate decided. */
  action: 'stored' | 'merged' | 'pending' | 'rejected';
  /**
   * ID of the stored or merged entry.
   * Null when action is 'pending' or 'rejected'.
   */
  id: string | null;
  /** Human-readable explanation of the decision. */
  reason: string;
  /** Cosine distance to the nearest match (when similarity check ran). */
  similarity?: number;
  /** Similar or conflicting records requiring sourced caller review; never automatic authority. */
  candidateIds?: string[];
  /**
   * Why Check B could not compare by meaning, so only the content hash was compared
   * (T16150). A one-shot process never loads the embedding model for it. Absent when it
   * compared, and when it was not due: trusted sources, and candidates decided before it,
   * whose `reason` says so. For internal use: no store prints it.
   */
  vectorUnavailable?: string;
}

// ============================================================================
// Constants
// ============================================================================

/** Cosine distance below which two entries are flagged as potential duplicate candidates. */
const DUPLICATE_THRESHOLD = 0.15;

/** Cosine distance below which two entries are considered closely related. */
const SIMILAR_THRESHOLD = 0.3;

/** Minimum confidence score required to store an entry. */
const MINIMUM_CONFIDENCE = 0.4;

/**
 * Title prefixes that identify known-noise entries (task lifecycle chatter,
 * session scaffolding, evidence bookkeeping, etc.).
 *
 * Check A0 in verifyCandidate rejects any candidate whose title starts with
 * one of these prefixes before any expensive hash/similarity work runs.
 *
 * Ported from brain-purge.ts:207-248 janitor classifier so this becomes the
 * single source of truth. brain-purge.ts should import this const if it needs
 * the same list (follow-on cleanup tracked separately).
 *
 * @task T993
 */
export const BRAIN_NOISE_PREFIXES: readonly string[] = [
  'Task start:',
  'Session note:',
  'Started work on:',
  'Fix evidence:',
  'Verified:',
  'Completed:',
  'Auto-generated:',
] as const;

/**
 * Negation markers used in polarity-flip contradiction detection.
 * A contradiction is signalled when exactly one of two related entries
 * contains one of these markers near shared keyword overlap.
 */
const NEGATION_MARKERS = [
  'not',
  'never',
  'no longer',
  'deprecated',
  'removed',
  'replaced',
  'broken',
  'avoid',
  'do not',
  "don't",
  'invalid',
  'obsolete',
];

// ============================================================================
// Helpers
// ============================================================================

/**
 * Compute a short SHA-256 prefix over the normalised text content.
 * Used for exact-duplicate detection without embedding.
 */
function contentHashPrefix(text: string): string {
  return createHash('sha256').update(text.trim().toLowerCase()).digest('hex').slice(0, 16);
}

/**
 * Polarity-flip contradiction heuristic.
 *
 * Returns true when exactly one of the two texts carries a negation marker
 * AND both texts share at least 3 meaningful keywords (>4 chars).
 *
 * This is intentionally approximate — false positives cause a supersede
 * write (safe), false negatives allow a duplicate (harmless, caught later
 * by cosine merge).
 */
function hasContradictingPolarity(existingText: string, newText: string): boolean {
  const existingLower = existingText.toLowerCase();
  const newLower = newText.toLowerCase();

  const existingNegated = NEGATION_MARKERS.some((m) => existingLower.includes(m));
  const newNegated = NEGATION_MARKERS.some((m) => newLower.includes(m));

  // Contradiction: exactly one of the two carries negation
  if (existingNegated === newNegated) return false;

  // Require at least 3 shared meaningful keywords
  const existingWords = new Set(existingLower.split(/\s+/).filter((w) => w.length > 4));
  const newWords = new Set(newLower.split(/\s+/).filter((w) => w.length > 4));
  const overlap = [...newWords].filter((w) => existingWords.has(w));

  return overlap.length >= 3;
}

/**
 * Increment the citation_count of an existing entry by 1.
 * Routes to the canonical typed table using the record identifier.
 */
async function incrementCitationCount(projectRoot: string, entryId: string): Promise<void> {
  const scope = captureProjectScope(projectRoot, worktreeScope.getStore());
  const { getBrainNativeDb, getBrainDb } = await import('../store/memory-sqlite.js');
  scope.execution?.assertActive();
  const db = await getBrainDb(scope.worktreeRoot);
  scope.execution?.assertActive();
  const nativeDb = getBrainNativeDb(scope.worktreeRoot);
  if (!nativeDb) throw new Error('E_CITATION_STORAGE_UNAVAILABLE: canonical native handle absent');
  if (scope.execution && nativeDb.isTransaction)
    throw new Error('Citation write cannot join an unowned native transaction');
  const kind =
    entryId.startsWith('D-') || /^D\d/.test(entryId)
      ? 'decisions'
      : entryId.startsWith('P-') || /^P\d/.test(entryId)
        ? 'patterns'
        : entryId.startsWith('L-') || /^L\d/.test(entryId)
          ? 'learnings'
          : 'observations';
  const table = `brain_${kind}`;
  // T13947: re-observing an auto row (a backfilled doc-attachment record, a
  // task stub) is not reinforcement; citing it would feed tier promotion.
  // A missing row still reaches the write below and fails as before.
  const citable = nativeDb
    .prepare(
      `SELECT CASE WHEN 1=1${autoRowExclusionClause(kind, `main.${table}`)} THEN 1 ELSE 0 END AS cite FROM main.${table} WHERE id = ?`,
    )
    .get(entryId);
  if (citable?.cite === 0) return;
  db.transaction((tx) => {
    scope.execution?.assertActive();
    if (scope.execution) assertOperationWriteFence(tx, scope.execution);
    const result = nativeDb
      .prepare(`UPDATE ${table} SET citation_count = citation_count + 1 WHERE id = ?`)
      .run(entryId);
    if (Number(result.changes) !== 1)
      throw new Error('E_CITATION_TARGET_MISSING: assessed entry changed before citation write');
  });
}

/**
 * Tables that support SHA-256 content-hash deduplication (T726 T737).
 *
 * All four typed tables now have a `content_hash` column (added in migration
 * T726 Wave 1A). The table searched is selected by the caller based on the
 * memory type being stored.
 */
export type HashDedupTable =
  | 'brain_observations'
  | 'brain_decisions'
  | 'brain_patterns'
  | 'brain_learnings';

/**
 * Check A: SHA-256 content-hash deduplication for any of the four brain tables.
 *
 * Queries the specified table for a row with a matching content_hash that is
 * still valid (invalid_at IS NULL). When a match is found, returns 'merged'
 * so the caller avoids a duplicate insert and instead increments citation_count
 * on the existing row.
 *
 * T737: Extended from observations-only to all four typed tables. Each table
 * now has the content_hash column (migration 20260416000005_t726-dedup-tier-columns).
 *
 * @param projectRoot - Project root for brain.db access
 * @param table - Which typed table to search
 * @param text - Candidate content text (hashed internally)
 */
async function hashDedupCheck(
  projectRoot: string,
  text: string,
  table: HashDedupTable = 'brain_observations',
  lesson?: boolean,
): Promise<{ matched: true; id: string } | { matched: false }> {
  const scope = captureProjectScope(projectRoot, worktreeScope.getStore());
  const { getBrainNativeDb, getBrainDb } = await import('../store/memory-sqlite.js');
  scope.execution?.assertActive();
  await getBrainDb(scope.worktreeRoot);
  scope.execution?.assertActive();
  const nativeDb = getBrainNativeDb(scope.worktreeRoot);
  if (!nativeDb) throw new Error('E_DEDUP_STORAGE_UNAVAILABLE: canonical native handle absent');
  const hash = contentHashPrefix(text);
  // T13989: lessons and other observations never merge into each other.
  const kind =
    lesson === undefined ? '' : lesson ? " AND type = 'lesson'" : " AND type != 'lesson'";
  const row = nativeDb
    .prepare(
      `SELECT id FROM ${table} WHERE content_hash = ?${memoryEligibilityClause(table)}${kind} LIMIT 1`,
    )
    .all(hash)[0];
  if (!row) return { matched: false };
  if (typeof row.id !== 'string' || !row.id)
    throw new Error('E_DEDUP_INVALID_RECORD: canonical duplicate has no valid identity');
  return { matched: true, id: row.id };
}

/**
 * Determine whether the candidate is from a trusted source that bypasses
 * the similarity/contradiction checks (Checks B).
 *
 * Explicit false wins over the supported owner/task-outcome comparison bypass.
 */
function isTrustedSource(candidate: MemoryCandidate): boolean {
  if (candidate.trusted === false) return false;
  if (candidate.trusted === true) return true;
  if (candidate.sourceConfidence === 'owner' || candidate.sourceConfidence === 'task-outcome') {
    return true;
  }
  return false;
}

/**
 * Public SHA-256 content-hash deduplication check.
 *
 * Exported for use by write paths (llm-extraction.ts, decisions.ts, patterns.ts)
 * that need to run hash dedup before an INSERT without going through the full
 * verifyCandidate gate (T736, T737).
 *
 * @param projectRoot - Project root for brain.db access
 * @param text - Candidate content text (hashed internally)
 * @param table - Which typed table to probe
 */
export async function checkHashDedup(
  projectRoot: string,
  text: string,
  table: HashDedupTable,
): Promise<{ matched: true; id: string } | { matched: false }> {
  return hashDedupCheck(projectRoot, text, table);
}

// ============================================================================
// Core Gate Logic
// ============================================================================

/**
 * Run a MemoryCandidate through the verification gate.
 *
 * Checks (in order):
 *   A0. Title-prefix blocklist (T993) — rejects known-noise titles before any DB work
 *   A. Content-hash deduplication (required; unavailable reads reject verification)
 *   C. Confidence threshold >= 0.40 (before similarity outcomes)
 *   B. Similarity and contradiction candidates (skipped for trusted sources)
 *
 * The gate NEVER stores the entry itself — it only decides whether the caller
 * should store, merge into an existing entry, queue as pending, or reject.
 *
 * To store after receiving action='stored', call the appropriate storage
 * function (observeBrain, storeLearning, storePattern, storeDecision).
 *
 * @param projectRoot - Project root for brain.db access
 * @param candidate - Candidate to verify
 * @returns GateResult describing what should happen, including explicit verification failures.
 * @remarks A duplicate citation is awaited before reporting merged. Required read/write
 * failure cannot authorize storage; inherited deadlines and cancellation are retained.
 * @example
 * ```ts
 * const result = await verifyCandidate(projectRoot, candidate);
 * ```
 */
export async function verifyCandidate(
  projectRoot: string,
  candidate: MemoryCandidate,
): Promise<GateResult> {
  const scope = captureProjectScope(projectRoot, worktreeScope.getStore());
  return worktreeScope.run(scope, async () => {
    try {
      // -----------------------------------------------------------------------
      // Check A0: Title-prefix blocklist (T993) — fastest possible rejection.
      // Rejects known-noise titles before any hash/similarity work runs.
      // -----------------------------------------------------------------------
      const candidateTitle = candidate.title ?? '';
      if (BRAIN_NOISE_PREFIXES.some((prefix) => candidateTitle.startsWith(prefix))) {
        return { action: 'rejected', id: null, reason: 'noise-prefix' };
      }

      // -----------------------------------------------------------------------
      // Check A: Content-hash dedup (always, fast)
      // T737: Route to the correct typed table based on the candidate's memory type.
      // -----------------------------------------------------------------------
      const dedupTable: HashDedupTable =
        candidate.memoryType === 'semantic'
          ? // semantic defaults to learnings unless the caller routes to decisions
            // (decisions bypass verifyCandidate and call storeDecision directly via
            //  llm-extraction storeExtracted — this branch covers learnings path)
            'brain_learnings'
          : candidate.memoryType === 'procedural'
            ? 'brain_patterns'
            : 'brain_observations'; // episodic → observations

      const hashCheck = await hashDedupCheck(
        scope.worktreeRoot,
        candidate.text,
        dedupTable,
        dedupTable === 'brain_observations' ? candidate.observationType === 'lesson' : undefined,
      );
      if (hashCheck.matched) {
        // A merged result is truthful only after its citation write settles.
        await incrementCitationCount(scope.worktreeRoot, hashCheck.id);
        return {
          action: 'merged',
          id: hashCheck.id,
          reason: `exact-duplicate (hash match, so not compared by meaning) of ${hashCheck.id}`,
        };
      }

      // -----------------------------------------------------------------------
      // Check C: Confidence threshold, before any similarity result can admit a new entry.
      // -----------------------------------------------------------------------
      if (candidate.confidence < MINIMUM_CONFIDENCE) {
        return {
          action: 'pending',
          id: null,
          reason: `confidence ${candidate.confidence.toFixed(2)} below minimum ${MINIMUM_CONFIDENCE}; compared by content hash only, not by meaning, because confidence is checked first`,
        };
      }

      // -----------------------------------------------------------------------
      // Check B: Cosine similarity + contradiction (skip for trusted sources)
      // -----------------------------------------------------------------------
      const trusted = isTrustedSource(candidate);
      let vectorUnavailable: string | undefined;

      if (!trusted && !isEmbeddingAvailable()) {
        vectorUnavailable = await whyNoEmbedding(scope.worktreeRoot);
      } else if (!trusted) {
        try {
          const found = await searchSimilarWithStatus(candidate.text, scope.worktreeRoot, 5);
          const similar = found.results;
          vectorUnavailable = found.unavailable;

          if (similar.length > 0) {
            const nearest = similar[0];

            if (nearest.distance < DUPLICATE_THRESHOLD) {
              // Similarity cannot establish that two claims are interchangeable.
              return {
                action: 'stored',
                id: null,
                candidateIds: [nearest.id],
                reason: `potential-duplicate of ${nearest.id} (cosine distance=${nearest.distance.toFixed(3)})`,
                similarity: nearest.distance,
              };
            }

            if (nearest.distance < SIMILAR_THRESHOLD) {
              // Related — check for contradiction
              if (hasContradictingPolarity(nearest.text, candidate.text)) {
                // Preserve both claims until the caller supplies sourced authority.
                return {
                  action: 'stored',
                  id: null,
                  reason: `potential-contradiction ${nearest.id}`,
                  candidateIds: [nearest.id],
                  similarity: nearest.distance,
                };
              }

              // Similar but not contradicting — store as new (link will be added post-storage)
              return {
                action: 'stored',
                id: null,
                reason: `similar-but-distinct to ${nearest.id} (distance=${nearest.distance.toFixed(3)})`,
                similarity: nearest.distance,
              };
            }
          }
        } catch (err) {
          scope.execution?.assertActive();
          vectorUnavailable = err instanceof Error ? err.message : String(err);
          // Embedding/similarity check failed — degrade to hash-only (already passed above)
        }
      }

      // All checks passed — caller may store only within the original lifetime.
      scope.execution?.assertActive();
      return {
        action: 'stored',
        id: null,
        reason: 'verified-new',
        ...(vectorUnavailable ? { vectorUnavailable } : {}),
      };
    } catch (err) {
      // Unavailable verification cannot authorize a new write.
      const message = err instanceof Error ? err.message : String(err);
      return {
        action: 'rejected',
        id: null,
        reason: `gate-error: ${message}`,
      };
    }
  });
}

/**
 * Run a batch of candidates through the verification gate sequentially.
 *
 * Sequential (not parallel) so that a 'merged' action on an earlier candidate
 * is visible as an existing entry when later candidates run their similarity checks.
 *
 * @param projectRoot - Project root for brain.db access
 * @param candidates - Array of candidates to verify
 * @returns Array of GateResults in input order
 */
export async function verifyBatch(
  projectRoot: string,
  candidates: MemoryCandidate[],
): Promise<GateResult[]> {
  const results: GateResult[] = [];
  for (const candidate of candidates) {
    results.push(await verifyCandidate(projectRoot, candidate));
  }
  return results;
}

// ============================================================================
// Storage Routing
// ============================================================================

/**
 * Store a verified candidate in the appropriate BRAIN table based on memoryType.
 *
 * Routes:
 *   semantic    → brain_learnings  (storeLearning)
 *   episodic    → brain_observations (observeBrain)
 *   procedural  → brain_patterns   (storePattern)
 *
 * Called only after verifyCandidate returns action='stored'.
 *
 * @param projectRoot - Project root for brain.db access
 * @param candidate - Verified candidate to store
 * @returns ID of the new entry or the actual normalized duplicate
 */
export async function storeVerifiedCandidate(
  projectRoot: string,
  candidate: MemoryCandidate,
): Promise<string> {
  return (await writeVerifiedCandidate(projectRoot, candidate)).id;
}

// Keep the public ID-only contract. Legacy entries can lack a hash, so the
// typed writer can still find a normalized duplicate after gate admission.
async function writeVerifiedCandidate(
  projectRoot: string,
  candidate: MemoryCandidate,
): Promise<{ id: string; stored: boolean; gateReason?: string }> {
  const title = candidate.title ?? candidate.text.slice(0, 120);

  switch (candidate.memoryType) {
    case 'semantic': {
      const { storeLearning } = await import('./learnings.js');
      // T992: _skipGate=true prevents re-entry into verifyAndStore (gate already ran above).
      const row = await storeLearning(projectRoot, {
        insight: candidate.text,
        source: candidate.source,
        confidence: candidate.confidence,
        actionable: candidate.source === 'task-completion',
        _skipGate: true,
      });
      return row;
    }

    case 'episodic': {
      const { observeBrain } = await import('./brain-retrieval.js');
      // T992: _skipGate=true prevents re-entry into verifyAndStore (gate already ran above).
      const result = await observeBrain(projectRoot, {
        text: candidate.text,
        title,
        sourceSessionId: candidate.sourceSessionId,
        sourceType: candidate.source === 'manual' ? 'manual' : 'agent',
        _skipGate: true,
      });
      return { id: result.id, stored: true };
    }

    case 'procedural': {
      const { storePattern } = await import('./patterns.js');
      // T992: _skipGate=true prevents re-entry into verifyAndStore (gate already ran above).
      const row = await storePattern(projectRoot, {
        type: 'workflow',
        pattern: candidate.text,
        context: title,
        _skipGate: true,
      });
      return row;
    }

    default: {
      // Exhaustive fallback — should never reach here with correct types
      const { observeBrain } = await import('./brain-retrieval.js');
      // T992: _skipGate=true prevents re-entry into verifyAndStore (gate already ran above).
      const result = await observeBrain(projectRoot, {
        text: candidate.text,
        title,
        sourceSessionId: candidate.sourceSessionId,
        sourceType: candidate.source === 'manual' ? 'manual' : 'agent',
        _skipGate: true,
      });
      return { id: result.id, stored: true };
    }
  }
}

/**
 * Full gate-and-store pipeline for a single candidate.
 *
 * Runs verifyCandidate then checks the final storage outcome when action='stored'.
 * Exact hash matches record a citation in verifyCandidate. Normalized matches use the typed writer.
 * For 'pending' and 'rejected', returns the GateResult with no storage.
 *
 * Similarity findings remain review candidates and never create supersession edges.
 *
 * @param projectRoot - Project root for brain.db access
 * @param candidate - Candidate to verify and store
 * @returns Final GateResult with the stored/merged entry ID populated.
 * @remarks Runs under captured project ownership and the original execution lifetime.
 * Rejected verification is retained; cancellation cannot become authorization to store.
 * @example
 * ```ts
 * const result = await verifyAndStore(projectRoot, candidate);
 * ```
 */
export async function verifyAndStore(
  projectRoot: string,
  candidate: MemoryCandidate,
): Promise<GateResult> {
  const scope = captureProjectScope(projectRoot, worktreeScope.getStore());
  return worktreeScope.run(scope, async () => {
    const gateResult = await verifyCandidate(scope.worktreeRoot, candidate);

    if (gateResult.action !== 'stored') {
      return gateResult;
    }

    try {
      scope.execution?.assertActive();
      const row = await writeVerifiedCandidate(scope.worktreeRoot, candidate);
      if (!row.stored) {
        return { action: 'merged', id: row.id, reason: row.gateReason ?? NORMALIZED_DUPLICATE };
      }
      return { ...gateResult, id: row.id };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        action: 'rejected',
        id: null,
        reason: `storage-error: ${message}`,
      };
    }
  });
}

/**
 * Full gate-and-store pipeline for a batch of candidates.
 *
 * Sequential execution ensures that earlier stores are visible to later similarity checks.
 *
 * @param projectRoot - Project root for brain.db access
 * @param candidates - Array of candidates to verify and store
 * @returns Array of final GateResults in input order
 */
export async function verifyAndStoreBatch(
  projectRoot: string,
  candidates: MemoryCandidate[],
): Promise<GateResult[]> {
  const results: GateResult[] = [];
  for (const candidate of candidates) {
    results.push(await verifyAndStore(projectRoot, candidate));
  }
  return results;
}
