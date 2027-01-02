/**
 * Sleep-Time Consolidation — LLM-driven background memory hygiene for CLEO BRAIN.
 *
 * Implements the "sleep-time compute" pattern inspired by Letta OS: after a
 * session ends, a cheap LLM pass runs in the background to:
 *   1. Merge near-duplicate entries (embedding similarity > 0.85)
 *   2. Judge the stale short-tier entries of low quality that Step 3 of the dream is about to
 *      evict. Runs there, through {@link pruneStaleWithModel}, before the evictions (T16870)
 *   3. Synthesize frequently-cited learnings into higher-quality patterns
 *   4. Extract cross-cutting insights from clusters of related observations
 *
 * All LLM calls route through {@link executeForRole} (T9320), which in turn
 * uses `resolveLLMForRole('consolidation')` (T9255) — so the provider + model
 * + credential come from `config.llm.roles.consolidation` →
 * `config.llm.default` → `config.llm.daemon` → implicit fallback, and the
 * matching transport (Anthropic Messages, OpenAI chat-completions, or any
 * future api-mode) is selected automatically. All errors are caught and
 * logged — nothing here may block session end.
 *
 * ## Structural fallback (no model answered)
 *
 * A model answer counts only when it parses into the shape its step expects;
 * an empty, failed or malformed reply is no answer. When no credential
 * resolves, or no call returns a usable answer, the run is conservative
 * (T13063) and reports `degraded: true`. A run that needed no model call
 * (nothing to judge) is not degraded:
 *   - Merge duplicates (step 1) evicts nothing: embedding similarity at or
 *     above the threshold only proposes pairs, and both rows of every pair are
 *     kept. `mergeDuplicates.degraded` is set when pairs were proposed but no
 *     usable answer came back. With an answer, only pairs the model marked
 *     `merge: true` are merged (a `supersedes` chain with a rollback receipt,
 *     T14639); a pair it did not judge is kept.
 *   - Prune stale (step 2) itself evicts and keeps nothing. If a model is set up, no stale entry ends
 *     in this run and the step is named as failed; if none is, the dream's own rule decides
 *     (`pruneStale.decidedBy`). `pruneStale.degraded` is set when there were candidates, even when
 *     another step's call was answered. With an answer, the candidates sent to the model are
 *     evicted or kept as it says.
 *   - Strengthen patterns (step 3) and generate insights (step 4) write
 *     nothing without a usable answer.
 *
 * ## Configuration
 *
 * Add to `config.json` under `brain.sleepConsolidation`:
 * ```json
 * {
 *   "brain": {
 *     "sleepConsolidation": {
 *       "enabled": true
 *     }
 *   }
 * }
 * ```
 *
 * @task T555
 * @epic T549
 * @see packages/core/src/memory/observer-reflector.ts (Observer/Reflector pattern)
 * @see packages/core/src/memory/brain-lifecycle.ts (runConsolidation)
 */

import { randomBytes } from 'node:crypto';
import type { TransportMessage } from '@cleocode/contracts/llm/normalized-response.js';
import type { ContextEngine } from '@cleocode/contracts/memory/context-engine.js';
import { executeForRole } from '../llm/role-executor.js';
import { swallowed } from '../logger.js';
import { type MemoryEvictionImage, writePlasticityMarkNative } from '../store/memory-accessor.js';
import { getBrainNativeDb } from '../store/memory-sqlite.js';
import { brainPageEdges } from '../store/schema/memory-schema.js';
import { typedAll } from '../store/typed-query.js';
import { autoRowExclusionClause, memoryEligibilityClause } from './eligibility.js';
import { storeLearning } from './learnings.js';
import { storePattern } from './patterns.js';
import { readMark } from './plasticity-pass.js';

// ============================================================================
// Constants
// ============================================================================

/**
 * Logical role for sleep-consolidation LLM calls.
 *
 * Forwarded to {@link executeForRole}, which resolves the concrete
 * provider/model/credential via `resolveLLMForRole('consolidation')` — so the
 * provider + model + credential come from `config.llm.roles.consolidation` →
 * `config.llm.default` → `config.llm.daemon` → implicit fallback (see
 * {@link IMPLICIT_FALLBACK_MODEL} in `llm/role-resolver.ts`).
 *
 * @task T9255
 */
const SLEEP_ROLE = 'consolidation' as const;

/** Embedding similarity threshold above which two entries are considered duplicates. */
const DUPLICATE_SIMILARITY_THRESHOLD = 0.85;

/** Minimum citation count to trigger pattern synthesis for a learning. */
const SYNTHESIS_CITATION_MIN = 3;

/** Maximum tokens for LLM responses. */
const MAX_RESPONSE_TOKENS = 1024;

/** Key in `brain_schema_meta`: the lessons the last synthesis was made from, as JSON (T16913). */
const SYNTHESIZED_MARK = 'dream:synthesized-lessons';

/** Source tag written to brain_observations for sleep-consolidation results. */
const SLEEP_SOURCE = 'sleep-consolidation';

/** Per-run counts of model calls (T13063). */
export interface LlmTracker {
  /** Number of {@link callLlm} calls this run made. */
  attempted: number;
  /** Number of {@link callLlm} calls in this run that returned a usable (parsed) answer. */
  answered: number;
  /** False when this run may not call a model: every step then keeps its candidates. */
  allowed: boolean;
}

// ============================================================================
// Internal row types
// ============================================================================

/** Minimal observation row returned from direct SQLite queries. */
interface RawObsRow {
  id: string;
  title: string | null;
  narrative: string | null;
  quality_score: number | null;
  citation_count: number;
  memory_tier: string | null;
  created_at: string | null;
  /** Float32 vector from `brain_embeddings` (node:sqlite returns BLOBs as Uint8Array). */
  embedding: Uint8Array | null;
}

/** Minimal learning row for synthesis queries. */
interface RawLearningRow {
  id: string;
  insight: string;
  confidence: number;
  citation_count: number;
  source: string | null;
  memory_tier: string | null;
}

// ============================================================================
// Result types
// ============================================================================

/** Count of changes from the merge-duplicates step. */
export interface MergeDuplicatesResult {
  /** Number of duplicate entries merged (soft-evicted clones). */
  merged: number;
  /** Number of LLM merge decisions made. */
  llmDecisions: number;
  /**
   * Pair merges that failed and were rolled back, leaving both entries
   * unchanged (T14639).
   */
  failed: number;
  /**
   * Pairs left unmerged because a `supersedes` edge from the kept to the
   * evicted observation already exists; its provenance is never overwritten
   * (T14640).
   */
  skipped: number;
  /**
   * Why the step failed, or the first pair failure when pairs were rolled
   * back (T14599, T14639). A failure such as a schema mismatch is reported
   * here instead of reading as "nothing to merge".
   */
  error?: string;
  /**
   * True when near-duplicate pairs were proposed but no usable model answer
   * came back, so both rows of every pair were kept (T13063).
   */
  degraded?: boolean;
}

/**
 * `provenance` JSON of the `supersedes` edge a near-duplicate merge writes
 * from the kept observation to the evicted one (T14639). It holds everything
 * needed to reverse the merge: clear the evicted row's `invalid_at` (it equals
 * {@link SleepMergeProvenance.invalidAt}), subtract
 * {@link SleepMergeProvenance.citationsAdded} from the kept row's
 * `citation_count`, and delete the edge.
 */
export interface SleepMergeProvenance {
  /** Always `sleep-consolidation:merge`. */
  source: typeof SLEEP_MERGE_PROVENANCE_SOURCE;
  /** Cosine similarity of the pair's embeddings. */
  similarity: number;
  /** Citations moved from the evicted row onto the kept row. */
  citationsAdded: number;
  /** The `invalid_at` value set on the evicted row. */
  invalidAt: string;
}

/** `source` of every {@link SleepMergeProvenance} record. */
export const SLEEP_MERGE_PROVENANCE_SOURCE = 'sleep-consolidation:merge';

/**
 * Thrown when a pair merge failed and its savepoint could not be rolled back
 * inside a caller's transaction (T14648, T14653). That transaction still holds
 * the pair's partial writes and only the caller can discard them, so sleep
 * consolidation runs no further step and this error propagates to the caller,
 * which must roll its transaction back instead of committing.
 */
export class SleepMergeAbortedError extends Error {
  /**
   * The merge step's counts at the abort: `merged` is 0 because nothing
   * committed, and `failed` counts the failed pairs (T14653).
   */
  readonly mergeDuplicates: MergeDuplicatesResult;

  /**
   * @param message - Why the merge aborted, naming the failed pair.
   * @param mergeDuplicates - The merge step's counts at the abort.
   */
  constructor(message: string, mergeDuplicates: MergeDuplicatesResult) {
    super(message);
    this.name = 'SleepMergeAbortedError';
    this.mergeDuplicates = mergeDuplicates;
  }
}

/** Count of changes from the prune-stale step. */
export interface PruneStaleResult {
  /** Number of entries soft-evicted. */
  pruned: number;
  /** Number of entries the LLM decided to preserve. */
  preserved: number;
  /**
   * True when stale candidates existed but no usable model answer came back
   * (no credential, a failed call, or a malformed reply), so this step kept
   * and evicted nothing (T13063). {@link PruneStaleResult.decidedBy} says what that means for them.
   */
  degraded?: boolean;
  /**
   * Who decided about the stale candidates (T16870): the `model`; the `rule` of Step 3, because
   * there is no model to ask; or `nobody`, because the model that is set up gave no usable answer,
   * and then Step 3 ends nothing. Absent when there were no candidates.
   */
  decidedBy?: 'model' | 'rule' | 'nobody';
  /** Receipt of the evictions (T16870); absent when none were made. */
  receiptPath?: string;
}

/** Count of changes from the strengthen-patterns step. */
export interface StrengthenPatternsResult {
  /** Number of high-citation learnings synthesized. */
  synthesized: number;
  /** Number of new patterns generated. */
  patternsGenerated: number;
}

/** Count of changes from the generate-insights step. */
export interface GenerateInsightsResult {
  /** Number of observation clusters processed. */
  clustersProcessed: number;
  /** Number of new insight observations stored. */
  insightsStored: number;
}

/** Wave 6 Dreamer upgrade result (T1146). */
export interface DreamerUpgradeResult {
  /** Number of observations with surprisal scores computed. */
  surprisalScored: number;
  /** Number of tree nodes written to brain_memory_trees. */
  treeNodesWritten: number;
  /** Number of brain_observations assigned to tree leaves. */
  treeObsAssigned: number;
  /** Total new BRAIN entries created by specialists. */
  specialistsCreated: number;
  /** Number of specialists that ran successfully. */
  specialistsRan: number;
  /** Number of specialists skipped (no LLM, no observations, etc.). */
  specialistsSkipped: number;
}

/** Aggregated result from the full sleep consolidation run. */
export interface SleepConsolidationResult {
  /** Whether the run was enabled and fully attempted. */
  ran: boolean;
  /**
   * True when the run made at least one model call and none returned a usable answer
   * (no credential, or every call failed or was malformed): only the conservative structural
   * fallback ran (T13063). False when disabled, when a model answered, and when
   * no step needed a model (nothing to judge). A step that got no usable answer
   * while others did reports its own flag, such as `pruneStale.degraded`.
   */
  degraded: boolean;
  /** Step 1: merge duplicates. */
  mergeDuplicates: MergeDuplicatesResult;
  /** Step 2: prune stale entries. */
  pruneStale: PruneStaleResult;
  /** Step 3: strengthen frequently-cited patterns. */
  strengthenPatterns: StrengthenPatternsResult;
  /** Step 4: generate cross-cutting insights. */
  generateInsights: GenerateInsightsResult;
  /** Steps 5-7: Wave 6 dreamer upgrade (T1146 — surprisal + tree + specialists). */
  dreamerUpgrade?: DreamerUpgradeResult;
  /**
   * Why steps 5-7 did not finish, e.g. `E_BRAIN_STORE_MISSING: …` (T14748).
   * Absent when they ran; `dreamerUpgrade` is then set.
   */
  dreamerUpgradeError?: string;
  /** Steps that failed, with the reason (T16870). Absent when none did. */
  failedSteps?: Array<{ step: string; error: string }>;
}

// ============================================================================
// Configuration
// ============================================================================

/** Sleep consolidation configuration resolved from config.json. */
export interface SleepConsolidationConfig {
  enabled: boolean;
}

/**
 * Load sleep consolidation configuration from the project config.
 * Defaults to enabled=true when config is missing or unreadable.
 *
 * @param projectRoot - Project root directory.
 */
async function loadSleepConfig(projectRoot: string): Promise<SleepConsolidationConfig> {
  try {
    const { loadConfig } = await import('../config.js');
    const config = await loadConfig(projectRoot);
    const brain = config.brain as Record<string, unknown> | undefined;
    const sc = brain?.['sleepConsolidation'] as Record<string, unknown> | undefined;
    return { enabled: sc?.['enabled'] !== false };
  } catch {
    return { enabled: true };
  }
}

// ============================================================================
// LLM client (shared with observer-reflector pattern)
// ============================================================================

/**
 * Issue a single LLM call for the consolidation role.
 *
 * Routes through {@link executeForRole} which resolves
 * provider/model/credential via the standard role chain (T9255) and dispatches
 * to the matching transport — Anthropic Messages, OpenAI chat-completions, or
 * any future API mode — based on the resolved provider. The previous hardcoded
 * `fetch('https://api.anthropic.com/v1/messages')` is gone, so changing
 * `config.llm.roles.consolidation.provider` actually changes the wire target.
 *
 * 30-second hard deadline via {@link AbortSignal.timeout} prevents open network
 * handles from blocking test process teardown (T753 root cause).
 *
 * Returns `null` when no credential is available, the call fails, or the reply
 * does not parse into a usable answer — callers then keep what they would
 * have changed (T13063).
 *
 * @param tracker - Run tracker; counts calls made and calls with a usable answer.
 * @param projectRoot - Project root for config + tier-5 credential lookup.
 * @param systemPrompt - System instruction for the LLM.
 * @param userContent - User message content.
 * @param parse - Turns the reply into the step's answer, or `null` when it is
 *   not usable; only a non-null result counts as answered.
 *
 * @task T9320
 */
async function callLlm<T>(
  tracker: LlmTracker,
  projectRoot: string,
  systemPrompt: string,
  userContent: string,
  parse: (raw: string) => T | null,
): Promise<T | null> {
  if (!tracker.allowed) return null;
  tracker.attempted++;
  const result = await executeForRole(SLEEP_ROLE, systemPrompt, userContent, {
    projectRoot,
    maxTokens: MAX_RESPONSE_TOKENS,
    signal: AbortSignal.timeout(30_000),
  });
  const content = result?.content;
  const answer = content ? parse(content) : null;
  if (answer !== null) tracker.answered++;
  return answer;
}

/**
 * Compress a plain-text payload via the injected {@link ContextEngine} when
 * the payload is large enough to warrant it.
 *
 * Converts the text to a single `user` TransportMessage, calls
 * {@link ContextEngine.compress}, and extracts the summary from the first
 * returned assistant message. Falls back to the original text on any error
 * so the consolidation pipeline is never blocked by a compression failure.
 *
 * @param text - Raw text payload to (potentially) compress.
 * @param engine - Optional context engine. When absent the original text is returned.
 * @param topic - Topic hint forwarded to {@link ContextEngine.compress}.
 */
async function _maybeCompress(
  text: string,
  engine: ContextEngine | undefined,
  topic: string,
): Promise<string> {
  if (engine === undefined) return text;
  const msgs: TransportMessage[] = [{ role: 'user', content: text }];
  const estimatedTokens = Math.ceil(text.length / 4);
  if (!engine.shouldCompress(estimatedTokens, 100_000)) return text;
  try {
    const result = await engine.compress(msgs, topic);
    const summaryMsg = result.compressedMessages.find((m) => m.role === 'assistant');
    return summaryMsg && typeof summaryMsg.content === 'string' ? summaryMsg.content : text;
  } catch {
    return text;
  }
}

/**
 * Attempt to parse LLM response as JSON. Strips markdown code fences before
 * parsing. Returns null on parse failure.
 */
function parseJson<T>(text: string): T | null {
  try {
    const cleaned = text
      .replace(/^```(?:json)?\s*/m, '')
      .replace(/\s*```\s*$/m, '')
      .trim();
    return JSON.parse(cleaned) as T;
  } catch {
    return null;
  }
}

// ============================================================================
// Cosine similarity helper
// ============================================================================

/**
 * Compute cosine similarity between two Float32 embedding buffers.
 *
 * Returns 0 when either buffer is null, empty, or different lengths.
 * Embeddings are stored as raw little-endian 4-byte floats (sqlite-vec format);
 * node:sqlite returns them as a plain `Uint8Array`, so they are read through a
 * `DataView` rather than `Buffer` methods.
 *
 * @param a - First embedding buffer.
 * @param b - Second embedding buffer.
 */
function cosineSimilarity(a: Uint8Array | null, b: Uint8Array | null): number {
  if (!a || !b || a.length === 0 || a.length !== b.length) return 0;

  const floatCount = Math.floor(a.length / 4);
  if (floatCount === 0) return 0;
  const viewA = new DataView(a.buffer, a.byteOffset, a.byteLength);
  const viewB = new DataView(b.buffer, b.byteOffset, b.byteLength);

  let dot = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < floatCount; i++) {
    const va = viewA.getFloat32(i * 4, true);
    const vb = viewB.getFloat32(i * 4, true);
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }

  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

// ============================================================================
// Step 1: Merge Duplicates
// ============================================================================

/**
 * Find near-duplicate entries using embedding cosine similarity > 0.85.
 *
 * For each pair above the threshold, asks the LLM whether to merge. Only a
 * pair the model marks `merge: true` is merged: the kept entry (the model's
 * `keep`, else the higher-quality one) gains the evicted entry's citation
 * count, and the duplicate is soft-evicted (invalid_at set).
 *
 * With no usable answer (no credential, a failed call, or a malformed reply)
 * both rows of every pair are kept and the result is marked `degraded`
 * (T13063).
 *
 * Vectors live in the `brain_embeddings` vec0 table, tagged by model; only
 * vectors of the current provider's model are comparable (T13740). A query
 * failure (for example a schema mismatch) propagates to the caller, which
 * reports it in {@link MergeDuplicatesResult.error} (T14599).
 *
 * Each pair merges in one savepoint: the evicted row is invalidated, its
 * citations move to the kept row, and a `supersedes` edge from the kept node
 * to the evicted node records a {@link SleepMergeProvenance} from which the
 * merge can be reversed. A failed pair rolls back, is counted in
 * {@link MergeDuplicatesResult.failed}, and the first failure is reported in
 * {@link MergeDuplicatesResult.error} (T14639). A pair whose edge already
 * exists is left unmerged and counted in {@link MergeDuplicatesResult.skipped},
 * so the earlier edge's provenance survives. If the rollback itself fails the
 * step stops and reports the merges already committed (T14640); inside a
 * caller's transaction nothing has committed, so it throws instead and the
 * caller must roll its transaction back (T14648).
 *
 * @param projectRoot - Project root for brain.db resolution.
 * @param tracker - Run tracker for model calls.
 * @param maxEnded - Most memories the step may end (T16866).
 */
async function stepMergeDuplicates(
  projectRoot: string,
  tracker: LlmTracker,
  maxEnded: number,
): Promise<MergeDuplicatesResult> {
  const { getBrainDb } = await import('../store/memory-sqlite.js');
  await getBrainDb(projectRoot);
  const nativeDb = getBrainNativeDb(projectRoot);
  if (!nativeDb) return { merged: 0, llmDecisions: 0, failed: 0, skipped: 0 };

  let merged = 0;
  let llmDecisions = 0;
  let failed = 0;
  let skipped = 0;
  let firstFailure: string | undefined;
  let rollbackFailure: string | undefined;
  const drizzle = await getBrainDb(projectRoot);
  const now = new Date().toISOString().replace('T', ' ').slice(0, 19);

  // `brain.embedding.enabled: false` means no vectors to compare (T13716).
  const { ensureEmbeddingProvider, getEmbeddingProvider } = await import('./brain-embedding.js');
  if (!(await ensureEmbeddingProvider(projectRoot)))
    return { merged: 0, llmDecisions: 0, failed: 0, skipped: 0 };

  // Fetch active short-tier observations that have a current-model embedding.
  const rows = typedAll<RawObsRow>(
    nativeDb.prepare(
      `
      SELECT o.id, o.title, o.narrative, o.quality_score, o.citation_count, o.memory_tier,
             o.created_at, e.embedding
      FROM brain_observations o
      JOIN brain_embeddings e ON e.id = o.id AND e.model = ?
      WHERE o.memory_tier = 'short'${memoryEligibilityClause('observations', 'o')}
      ORDER BY o.quality_score DESC
      LIMIT 200
    `,
    ),
    getEmbeddingProvider()?.model ?? '',
  );

  if (rows.length < 2) return { merged: 0, llmDecisions: 0, failed: 0, skipped: 0 };

  // Build candidate pairs above the similarity threshold
  const pairs: Array<{ a: RawObsRow; b: RawObsRow; similarity: number }> = [];
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const sim = cosineSimilarity(rows[i]!.embedding, rows[j]!.embedding);
      if (sim >= DUPLICATE_SIMILARITY_THRESHOLD) {
        pairs.push({ a: rows[i]!, b: rows[j]!, similarity: sim });
      }
    }
  }

  if (pairs.length === 0) return { merged: 0, llmDecisions: 0, failed: 0, skipped: 0 };

  // Ask the LLM for a batch merge decision (max 10 pairs per call)
  const pairBatch = pairs.slice(0, Math.min(10, maxEnded));
  if (pairBatch.length === 0) return { merged: 0, llmDecisions: 0, failed: 0, skipped: 0 };
  const pairDescriptions = pairBatch.map(({ a, b, similarity }, idx) => ({
    pair: idx,
    similarity: Math.round(similarity * 100) / 100,
    a: { id: a.id, text: `${a.title ?? ''} ${a.narrative ?? ''}`.trim().slice(0, 120) },
    b: { id: b.id, text: `${b.title ?? ''} ${b.narrative ?? ''}`.trim().slice(0, 120) },
  }));

  const systemPrompt =
    'You are a memory deduplication assistant. Given pairs of nearly-identical memory entries ' +
    'evaluate whether they should be merged. For each pair output: {"pair":N,"merge":true/false,"keep":"<id>"}. ' +
    'Output a JSON array only, no prose. Merge when content is substantially the same; keep when content is distinct.';

  const userContent = `Memory entry pairs to evaluate:\n${JSON.stringify(pairDescriptions, null, 2)}`;

  interface MergeDecision {
    pair: number;
    merge: boolean;
    keep: string;
  }

  const decisions = await callLlm(tracker, projectRoot, systemPrompt, userContent, (raw) => {
    const parsed = parseJson<MergeDecision[]>(raw);
    return Array.isArray(parsed) ? parsed : null;
  });
  // Similarity only proposes pairs; without a usable answer both rows of every
  // pair are kept (T13063).
  if (decisions === null)
    return { merged: 0, llmDecisions: 0, failed: 0, skipped: 0, degraded: true };
  llmDecisions = decisions.filter((d) => d.merge).length;

  // Apply the model's decisions; a pair it did not judge is kept.
  const processedIds = new Set<string>();
  for (let idx = 0; idx < pairBatch.length; idx++) {
    const { a, b, similarity } = pairBatch[idx]!;
    if (processedIds.has(a.id) || processedIds.has(b.id)) continue;

    const decision = decisions.find((d) => d.pair === idx);
    if (decision?.merge !== true) continue;

    // Determine which to keep: prefer LLM decision, fallback to higher quality
    let keepId: string;
    let evictId: string;
    if (decision?.keep === a.id || decision?.keep === b.id) {
      keepId = decision.keep;
      evictId = keepId === a.id ? b.id : a.id;
    } else {
      const aQ = a.quality_score ?? 0.5;
      const bQ = b.quality_score ?? 0.5;
      keepId = aQ >= bQ ? a.id : b.id;
      evictId = keepId === a.id ? b.id : a.id;
    }

    const evictRow = a.id === evictId ? a : b;
    const citationsAdded = evictRow.citation_count ?? 0;
    const provenance: SleepMergeProvenance = {
      source: SLEEP_MERGE_PROVENANCE_SOURCE,
      similarity: Math.round(similarity * 10_000) / 10_000,
      citationsAdded,
      invalidAt: now,
    };

    // One pair = one transaction (T14639): record the supersedes edge, evict
    // and credit citations together, or roll all three back. An edge that
    // already exists for the pair is never overwritten: its provenance may be
    // the only record that reverses an earlier merge (T14640).
    const startedInTransaction = nativeDb.isTransaction;
    nativeDb.prepare('SAVEPOINT sleep_merge_pair').run();
    try {
      const inserted = drizzle
        .insert(brainPageEdges)
        .values({
          fromId: `observation:${keepId}`,
          toId: `observation:${evictId}`,
          edgeType: 'supersedes',
          provenance: JSON.stringify(provenance),
          weight: provenance.similarity,
          createdAt: now,
        })
        .onConflictDoNothing({
          target: [brainPageEdges.fromId, brainPageEdges.toId, brainPageEdges.edgeType],
        })
        .returning({ fromId: brainPageEdges.fromId })
        .all();
      if (inserted.length === 0) {
        nativeDb.prepare('RELEASE sleep_merge_pair').run();
        skipped++;
        continue;
      }

      const evicted = nativeDb
        .prepare(
          `UPDATE brain_observations SET invalid_at = ?, updated_at = ? WHERE id = ? AND invalid_at IS NULL`,
        )
        .run(now, now, evictId);
      if (evicted.changes !== 1) {
        throw new Error(`observation ${evictId} is no longer active`);
      }

      if (citationsAdded > 0) {
        nativeDb
          .prepare(
            `UPDATE brain_observations SET citation_count = citation_count + ?, updated_at = ? WHERE id = ?`,
          )
          .run(citationsAdded, now, keepId);
      }

      nativeDb.prepare('RELEASE sleep_merge_pair').run();
      merged++;
      processedIds.add(a.id);
      processedIds.add(b.id);
    } catch (err) {
      failed++;
      // Drizzle wraps the SQLite error as `cause` under a generic "Failed query".
      const cause = err instanceof Error && err.cause instanceof Error ? err.cause : err;
      firstFailure ??= `${keepId} <- ${evictId}: ${cause instanceof Error ? cause.message : String(cause)}`;
      try {
        nativeDb.prepare('ROLLBACK TO sleep_merge_pair').run();
        nativeDb.prepare('RELEASE sleep_merge_pair').run();
      } catch (rollbackErr) {
        // The pair's partial writes cannot be undone by savepoint. Discard the
        // transaction this pair opened (earlier pairs already committed on
        // their RELEASE), stop merging, and report what did commit (T14640).
        rollbackFailure = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
        if (startedInTransaction) {
          // Inside a caller's transaction nothing here has committed: every
          // RELEASE only folded a pair into the caller's transaction, which
          // still holds this pair's partial writes. Only the caller can
          // discard them, so rethrow instead of reporting merges (T14648).
          const message =
            `sleep merge rollback failed inside a caller transaction (${rollbackFailure}); ` +
            `pair ${keepId} <- ${evictId} failed: ${firstFailure}; nothing committed, ` +
            'roll back the caller transaction';
          // @sync-invariant none:local-only the caller's open transaction still holds the uncommitted writes; nothing is committed
          throw new SleepMergeAbortedError(message, {
            merged: 0,
            llmDecisions,
            failed,
            skipped,
            error: message,
          });
        }
        if (nativeDb.isTransaction) {
          try {
            nativeDb.exec('ROLLBACK');
          } catch (abortErr) {
            rollbackFailure += `; ROLLBACK failed: ${abortErr instanceof Error ? abortErr.message : String(abortErr)}`;
          }
        }
        break;
      }
    }
  }

  const errors: string[] = [];
  if (firstFailure !== undefined) {
    errors.push(`${failed} pair merge(s) rolled back; first: ${firstFailure}`);
  }
  if (rollbackFailure !== undefined) {
    errors.push(
      `rollback of the failed pair failed (${rollbackFailure}); stopped after ${merged} committed merge(s)`,
    );
  }
  return {
    merged,
    llmDecisions,
    failed,
    skipped,
    ...(errors.length > 0 ? { error: errors.join('; ') } : {}),
  };
}

// ============================================================================
// Step 2: Prune Stale Entries
// ============================================================================

/**
 * Whether a model is set up for the dream, whatever became of it: the configuration names one, one
 * was found, or a login is stored. A stopped local model and an expired login are set up as well,
 * they only do not answer. A local model that no configuration names leaves no trace once it stops.
 */
async function hasModel(projectRoot: string): Promise<boolean> {
  const { resolveLLMForRole } = await import('../llm/role-resolver.js');
  const { source, credential } = await resolveLLMForRole(SLEEP_ROLE, { projectRoot });
  if (source !== 'implicit-fallback' || credential) return true;
  const { listCredentials } = await import('../llm/credentials-store.js');
  return (await listCredentials()).some(({ disabled }) => disabled !== true);
}

/** An observation that is good enough to become a lesson or a pattern. */
export interface PromotedText {
  id: string;
  kind: string;
  date: string;
  text: string;
}

/**
 * Ask the model for the lasting lesson in each of these observations (T16912).
 *
 * The best-rated observations are mostly reports of their day: what shipped, what was filed. Their
 * words would be wrong as a lesson some weeks later, so only what stays true is taken out of them.
 *
 * @param projectRoot - Project root for the configuration and the credential.
 * @param tracker - Counts of model calls of the run.
 * @param observations - The observations to read.
 * @returns For each id its lesson, or `null` when it holds none; `no-model` when there is no model to
 *   ask; `no-answer` when there is one, but its answer is missing or unusable.
 * @example
 * ```ts
 * const answer = await distilLessons(root, calls, [{ id: 'O-1', kind: 'learning', date, text }]);
 * if (answer instanceof Map) answer.get('O-1'); // 'Run the checks before the tag is pushed'
 * ```
 */
export async function distilLessons(
  projectRoot: string,
  tracker: LlmTracker,
  observations: readonly PromotedText[],
): Promise<Map<string, string | null> | 'no-model' | 'no-answer'> {
  const { enabled } = await loadSleepConfig(projectRoot).catch(() => ({ enabled: true }));
  if (!enabled || !tracker.allowed) return 'no-model';
  const systemPrompt =
    'You are a lesson writer. Each entry is a note from past work on a software project. Write down ' +
    'what stays true and helps somebody later: for kind "learning" a fact or a rule, for kind ' +
    '"pattern" a way of working that proved itself. At most 60 words, understandable without the ' +
    'note, only what the note says. Progress, versions, counts and plans of that day are no lesson: ' +
    'answer null for a note that holds nothing else. ' +
    'Return JSON with every id: {"lessons":[{"id":"...","text":"..." or null}]}. Output JSON only.';
  const userContent = `Notes:\n${JSON.stringify(
    observations.map(({ text, ...rest }) => ({ ...rest, text: text.slice(0, 2000) })),
    null,
    2,
  )}`;
  const waiting = new Set(observations.map(({ id }) => id));
  const answer = await callLlm(tracker, projectRoot, systemPrompt, userContent, (raw) => {
    const lessons = parseJson<{ lessons: Array<{ id: string; text: string | null }> }>(
      raw,
    )?.lessons;
    if (!Array.isArray(lessons)) return null;
    const usable = lessons.every(
      (lesson) =>
        waiting.has(lesson?.id) && (lesson.text === null || typeof lesson.text === 'string'),
    );
    return usable ? new Map(lessons.map(({ id, text }) => [id, text?.trim() || null])) : null;
  });
  return answer ?? ((await hasModel(projectRoot)) ? 'no-answer' : 'no-model');
}

/** What the model is shown of one candidate: the text columns of its table. */
const JUDGED_TEXT: Record<MemoryEvictionImage['table'], string> = {
  brain_observations: "COALESCE(title, '') || ' ' || COALESCE(narrative, '')",
  brain_learnings: "insight || ' ' || COALESCE(application, '')",
  brain_patterns: "pattern || ' ' || COALESCE(context, '')",
};

/**
 * Let a model judge the stale short-tier memories that Step 3 of the dream is about to evict.
 *
 * It sees exactly those rows: over 7 days old, of low quality, never a decision or a verified one,
 * the worst first. What it wants to keep moves to the medium tier, so no later run evicts it for
 * the same reason. The rest is ended under a receipt that is written before the change
 * (`cleo memory supersede-rollback`).
 *
 * With no usable answer it changes nothing, and the result is `degraded` (T13063). If a model is set
 * up, nobody has decided then, and Step 3 ends nothing in this run; the next dream asks again. If
 * none is set up or the run may not call one, the rule of Step 3 decides.
 *
 * Until T16870 this ran after Step 3 and read a column no store has; the error was swallowed, so
 * it never judged anything.
 *
 * @param projectRoot - Project root for brain.db resolution.
 * @param tracker - Counts of model calls of the run.
 * @param maxRows - Most memories to judge, so most it may end.
 * @returns What was ended and kept.
 * @example
 * ```ts
 * const calls = { attempted: 0, answered: 0, allowed: true };
 * const { pruned, preserved } = await pruneStaleWithModel(root, calls, 50);
 * ```
 */
export async function pruneStaleWithModel(
  projectRoot: string,
  tracker: LlmTracker,
  maxRows: number,
): Promise<PruneStaleResult> {
  const none: PruneStaleResult = { pruned: 0, preserved: 0 };
  if (!(await loadSleepConfig(projectRoot).catch(() => ({ enabled: true }))).enabled) return none;
  const { getBrainDb } = await import('../store/memory-sqlite.js');
  await getBrainDb(projectRoot);
  const nativeDb = getBrainNativeDb(projectRoot);
  if (!nativeDb) return none;

  const { evictStaleMemories, evictWithReceipt } = await import('./stale-eviction.js');
  const { evicted: stale } = evictStaleMemories(nativeDb, projectRoot, 'short', {
    dryRun: true,
    maxRows,
  });
  const judged = stale.flatMap(({ table, id }) => {
    const [row] = typedAll<{
      updatedAt: string | null;
      quality: number | null;
      citations: number | null;
      age: number | null;
      text: string;
    }>(
      nativeDb.prepare(
        `SELECT updated_at AS updatedAt, quality_score AS quality, citation_count AS citations,
                CAST(julianday('now') - julianday(${table === 'brain_patterns' ? 'extracted_at' : 'created_at'}) AS INTEGER) AS age,
                ${JUDGED_TEXT[table]} AS text
         FROM ${table} WHERE id = ?`,
      ),
      id,
    );
    return row ? [{ ...row, table, id }] : [];
  });
  if (judged.length === 0) return none;

  const systemPrompt =
    'You are a memory curator. Given a list of low-quality, stale memory entries, ' +
    'decide which ones are worth preserving (i.e. contain unique, non-redundant information ' +
    'that would be hard to reconstruct). Return a JSON array of IDs to preserve: {"preserve":["id1","id2",...]}. ' +
    'Only preserve entries with genuinely unique information. When in doubt, allow eviction.';
  const userContent = `Candidate entries for eviction:\n${JSON.stringify(
    judged.map(({ id, age, quality, citations, text }) => ({
      id,
      age_days: age,
      quality: quality === null ? null : Math.round(quality * 100) / 100,
      citations,
      text: text.trim().slice(0, 200),
    })),
    null,
    2,
  )}`;
  // An answer that names anything but the memories it was shown is no answer: taken literally it
  // would let all of them go.
  const shown = new Set<unknown>(judged.map(({ id }) => id));
  const parsed = await callLlm(tracker, projectRoot, systemPrompt, userContent, (raw) => {
    const decision = parseJson<{ preserve: string[] }>(raw);
    return decision &&
      Array.isArray(decision.preserve) &&
      decision.preserve.every((id) => shown.has(id))
      ? decision
      : null;
  });
  if (parsed === null) {
    // Whoever has set up a judge does not lose memories because it was away for a moment.
    const judge = tracker.allowed && (await hasModel(projectRoot));
    return { ...none, degraded: true, decidedBy: judge ? 'nobody' : 'rule' };
  }

  const keep = new Set(parsed.preserve);
  const { keepJudgedMemoriesNative } = await import('../store/memory-accessor.js');
  const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const preserved = keepJudgedMemoriesNative(
    nativeDb,
    judged.filter(({ id }) => keep.has(id)),
    now,
    'kept by the model: unique although of low quality (T16870)',
  );
  // A memory that was cited or edited while the model thought is another one now.
  const drop = judged.filter(
    ({ table, id, updatedAt, citations }) =>
      !keep.has(id) &&
      nativeDb
        .prepare(`SELECT 1 FROM ${table} WHERE id = ? AND updated_at IS ? AND citation_count IS ?`)
        .get(id, updatedAt, citations),
  );
  if (drop.length === 0) return { pruned: 0, preserved, decidedBy: 'model' };
  const { changed, receiptPath } = evictWithReceipt(nativeDb, projectRoot, 'evict-model', drop);
  return { pruned: changed.size, preserved, decidedBy: 'model', receiptPath };
}

// ============================================================================
// Step 3: Strengthen Patterns
// ============================================================================

/**
 * Find learnings cited >= SYNTHESIS_CITATION_MIN times and ask the LLM to
 * synthesize them into a single higher-quality pattern entry.
 *
 * The synthesized pattern is stored via storePattern() with
 * source='sleep-consolidation'. The original learnings are left intact.
 *
 * @param projectRoot - Project root for brain.db resolution.
 * @param tracker - Run tracker for model calls.
 * @param contextEngine - Optional engine used to compress oversized learning batches.
 */
async function stepStrengthenPatterns(
  projectRoot: string,
  tracker: LlmTracker,
  contextEngine?: ContextEngine,
): Promise<StrengthenPatternsResult> {
  const { getBrainDb } = await import('../store/memory-sqlite.js');
  await getBrainDb(projectRoot);
  const nativeDb = getBrainNativeDb(projectRoot);
  if (!nativeDb) return { synthesized: 0, patternsGenerated: 0 };

  const candidates = typedAll<RawLearningRow>(
    nativeDb.prepare(
      `
      SELECT id, insight, confidence, citation_count, source, memory_tier
      FROM brain_learnings
      WHERE citation_count >= ?
        AND invalid_at IS NULL
      ORDER BY citation_count DESC, confidence DESC
      LIMIT 10
    `,
    ),
    SYNTHESIS_CITATION_MIN,
  );
  // The same lessons are not put to the model again in every dream (T16913).
  const lessons = candidates.map(({ id }) => id).sort();
  const before = readMark(nativeDb, SYNTHESIZED_MARK);
  const known = new Set<string>(before === null ? [] : JSON.parse(before));
  if (lessons.every((id) => known.has(id))) return { synthesized: 0, patternsGenerated: 0 };

  // What exists already, whoever made it: the table does not say which ones a dream built. Until
  // T16913 this asked for a column no store has, so the model was told that there are none.
  const existingPatterns = typedAll<{ pattern: string }>(
    nativeDb.prepare(
      `
      SELECT pattern FROM brain_patterns
      WHERE invalid_at IS NULL${autoRowExclusionClause('patterns', 'brain_patterns')}
      ORDER BY frequency DESC, extracted_at DESC, id
      LIMIT 30
    `,
    ),
  );
  const existingPatternTexts = existingPatterns.map((p) => p.pattern.slice(0, 120)).join('; ');

  const learningDescriptions = candidates.map((l) => ({
    id: l.id,
    insight: l.insight.slice(0, 200),
    citations: l.citation_count,
    confidence: Math.round(l.confidence * 100) / 100,
  }));

  const systemPrompt =
    'You are a knowledge synthesizer. Given frequently-cited learnings, extract 1-3 ' +
    'higher-order patterns that capture the essence of what has been repeatedly confirmed. ' +
    'Each pattern should be actionable and generalizable. ' +
    'Return JSON: {"patterns":[{"pattern":"...","context":"...","impact":"high|medium|low"}]}. ' +
    'Skip patterns already captured in the existing list. Output JSON only, no prose.';

  const rawUserContent =
    `Frequently-cited learnings to synthesize:\n${JSON.stringify(learningDescriptions, null, 2)}\n\n` +
    `Already captured patterns (do not duplicate): ${existingPatternTexts || 'none'}`;

  // When a ContextEngine is injected, compress oversized learning batches before
  // sending to the LLM to stay within the context window.
  const userContent = await _maybeCompress(rawUserContent, contextEngine, 'learning synthesis');

  interface SynthesisOutput {
    patterns: Array<{ pattern: string; context: string; impact?: string }>;
  }

  const parsed = await callLlm(tracker, projectRoot, systemPrompt, userContent, (raw) => {
    const output = parseJson<SynthesisOutput>(raw);
    return output && Array.isArray(output.patterns) ? output : null;
  });
  if (parsed === null) return { synthesized: candidates.length, patternsGenerated: 0 };

  let patternsGenerated = 0;
  for (const p of parsed.patterns) {
    if (!p.pattern?.trim()) continue;
    try {
      const impact =
        p.impact === 'high' || p.impact === 'medium' || p.impact === 'low' ? p.impact : 'medium';
      const saved = await storePattern(projectRoot, {
        type: 'optimization',
        pattern: p.pattern.slice(0, 500),
        context: (p.context ?? '').slice(0, 500),
        impact,
        source: SLEEP_SOURCE,
      });
      if (saved.stored) patternsGenerated++;
    } catch (err) {
      console.warn('[sleep-consolidation] a pattern was not stored:', err);
    }
  }
  writePlasticityMarkNative(nativeDb, SYNTHESIZED_MARK, JSON.stringify(lessons));

  return { synthesized: candidates.length, patternsGenerated };
}

// ============================================================================
// Step 4: Generate Cross-Cutting Insights
// ============================================================================

/**
 * Cluster recent observations by shared entity overlap and ask the LLM to
 * extract a cross-cutting insight for each cluster.
 *
 * Insights are stored as brain_observations with source='sleep-consolidation'
 * and memory_tier='medium' (they represent synthesized knowledge).
 *
 * @param projectRoot - Project root for brain.db resolution.
 * @param tracker - Run tracker for model calls.
 * @param contextEngine - Optional engine used to compress oversized cluster payloads.
 */
async function stepGenerateInsights(
  projectRoot: string,
  tracker: LlmTracker,
  contextEngine?: ContextEngine,
): Promise<GenerateInsightsResult> {
  const { getBrainDb } = await import('../store/memory-sqlite.js');
  await getBrainDb(projectRoot);
  const nativeDb = getBrainNativeDb(projectRoot);
  if (!nativeDb) return { clustersProcessed: 0, insightsStored: 0 };

  // Fetch recent non-sleep observations (last 14 days)
  const recent14d = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000)
    .toISOString()
    .replace('T', ' ')
    .slice(0, 19);

  interface TextRow {
    id: string;
    text: string;
  }

  const observations = typedAll<TextRow>(
    nativeDb.prepare(
      `
      SELECT id,
             COALESCE(title, '') || ' ' || COALESCE(narrative, '') AS text
      FROM brain_observations
      WHERE created_at >= ?${memoryEligibilityClause('observations')}
        AND (source_type IS NULL OR source_type NOT IN (?, 'observer-compressed'))
      ORDER BY quality_score DESC
      LIMIT 60
    `,
    ),
    recent14d,
    SLEEP_SOURCE,
  );

  if (observations.length < 5) return { clustersProcessed: 0, insightsStored: 0 };

  // Simple entity-based clustering: tokenise each observation into words >=4
  // chars, group observations sharing >= 3 tokens into the same cluster.
  const STOP = new Set([
    'this',
    'that',
    'with',
    'from',
    'have',
    'been',
    'will',
    'when',
    'then',
    'they',
    'were',
    'also',
    'into',
    'over',
    'some',
    'more',
    'very',
    'just',
    'each',
    'both',
  ]);

  function tokenize(text: string): Set<string> {
    const tokens = text
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 4 && !STOP.has(t));
    return new Set(tokens);
  }

  const tokenSets = observations.map((o) => ({ id: o.id, text: o.text, tokens: tokenize(o.text) }));

  // Build clusters greedily (each observation joins the first compatible cluster)
  const clusters: Array<{ memberIds: string[]; texts: string[] }> = [];

  for (const obs of tokenSets) {
    let placed = false;
    for (const cluster of clusters) {
      // Check overlap with the first member of the cluster
      const firstText = tokenSets.find((t) => t.id === cluster.memberIds[0]);
      if (!firstText) continue;
      let shared = 0;
      for (const tok of obs.tokens) {
        if (firstText.tokens.has(tok)) shared++;
      }
      if (shared >= 3) {
        cluster.memberIds.push(obs.id);
        cluster.texts.push(obs.text.slice(0, 120));
        placed = true;
        break;
      }
    }
    if (!placed && clusters.length < 5) {
      clusters.push({ memberIds: [obs.id], texts: [obs.text.slice(0, 120)] });
    }
  }

  // Only process clusters with >= 3 members
  const validClusters = clusters.filter((c) => c.memberIds.length >= 3);
  if (validClusters.length === 0) return { clustersProcessed: 0, insightsStored: 0 };

  const clusterDescriptions = validClusters.map((c, i) => ({
    cluster: i,
    entries: c.texts.slice(0, 5),
  }));

  const systemPrompt =
    'You are a cross-domain insight extractor. Given clusters of related memory entries, ' +
    'identify one cross-cutting insight per cluster that would not be obvious from any single entry. ' +
    'Return JSON: {"insights":[{"cluster":N,"insight":"...","confidence":0.0-1.0}]}. ' +
    'Only include high-value insights (confidence >= 0.7). Output JSON only, no prose.';

  const rawUserContent = `Memory clusters to analyse:\n${JSON.stringify(clusterDescriptions, null, 2)}`;

  // Compress oversized cluster payloads via the injected ContextEngine when available.
  const userContent = await _maybeCompress(rawUserContent, contextEngine, 'insight extraction');

  interface InsightOutput {
    insights: Array<{ cluster: number; insight: string; confidence: number }>;
  }

  const parsed = await callLlm(tracker, projectRoot, systemPrompt, userContent, (raw) => {
    const output = parseJson<InsightOutput>(raw);
    return output && Array.isArray(output.insights) ? output : null;
  });
  if (parsed === null) return { clustersProcessed: validClusters.length, insightsStored: 0 };

  let insightsStored = 0;
  const now = new Date().toISOString().replace('T', ' ').slice(0, 19);

  for (const insight of parsed.insights) {
    if (!insight.insight?.trim()) continue;
    const confidence = Math.max(0, Math.min(1, insight.confidence ?? 0.7));
    if (confidence < 0.7) continue;

    try {
      // Store as a learning (cross-cutting insights are learnings, not observations)
      const saved = await storeLearning(projectRoot, {
        insight: insight.insight.slice(0, 500),
        source: SLEEP_SOURCE,
        confidence,
        actionable: true,
        application: 'Cross-cutting insight synthesized from clustered observations',
      });
      if (saved.stored) insightsStored++;
    } catch {
      /* best-effort */
    }
  }

  // Log the run itself as an observation for traceability
  if (insightsStored > 0) {
    try {
      const runId = `O-${randomBytes(4).toString('hex')}`;
      nativeDb
        .prepare(
          `
          INSERT INTO brain_observations
            (id, type, title, narrative, source_type, quality_score, memory_tier, created_at)
          VALUES (?, 'change', ?, ?, ?, 0.6, 'short', ?)
        `,
        )
        .run(
          runId,
          `[sleep-consolidation] Insight generation run`,
          `Generated ${insightsStored} cross-cutting insights from ${validClusters.length} clusters.`,
          SLEEP_SOURCE,
          now,
        );
    } catch (err) {
      swallowed('sleep-consolidation.stepGenerateInsights', err);
      /* best-effort */
    }
  }

  return { clustersProcessed: validClusters.length, insightsStored };
}

// ============================================================================
// Main entry point
// ============================================================================

/**
 * Run the full sleep-time consolidation pipeline for CLEO BRAIN.
 *
 * This is the main entry point for LLM-driven background memory hygiene.
 * It is designed to run after session end (via setImmediate) and throws only
 * {@link SleepMergeAbortedError}: a failed merge whose rollback failed inside
 * a caller's transaction stops the pipeline and propagates, so the caller
 * rolls back instead of committing partial writes (T14653). Every other error
 * is caught and logged.
 *
 * Steps (in order):
 *   1. Merge duplicates — embedding similarity proposes pairs; only the LLM's decision merges
 *   2. Prune stale — already done inside Step 3 of the dream, see {@link pruneStaleWithModel};
 *      its result is passed in as `earlier`
 *   3. Strengthen patterns — synthesize frequently-cited learnings into patterns
 *   4. Generate insights — extract cross-cutting insights from observation clusters
 *
 * Graceful degradation: when no usable model answer comes back (no
 * credential, or every call fails or is malformed), the run follows the
 * conservative rules in the module header, evicts nothing, and reports
 * `degraded: true` (T13063).
 *
 * @param projectRoot - Project root directory for brain.db resolution.
 * @param contextEngine - Optional context engine for LLM-backed compression of
 *   large narrative batches. When provided, oversized observation payloads are
 *   compressed via {@link ContextEngine.compress} before being sent to the LLM,
 *   staying within the model's context window. When absent, raw payloads are
 *   used unchanged (the existing behaviour).
 * @param callModels - Whether the steps may call a model; false is the degraded run above.
 * @param maxEnded - Most memories Step 1 may end (T16866).
 * @param earlier - What the model prune did in this dream, and the model calls it made.
 * @returns Aggregated result counts from each step.
 * @throws {SleepMergeAbortedError} When a merge rollback failed inside a caller
 *   transaction; its `mergeDuplicates.failed` counts the failed pairs.
 */
export async function runSleepConsolidation(
  projectRoot: string,
  contextEngine?: ContextEngine,
  callModels = true,
  maxEnded = Number.POSITIVE_INFINITY,
  earlier: { pruneStale?: PruneStaleResult; calls?: LlmTracker } = {},
): Promise<SleepConsolidationResult> {
  const empty: SleepConsolidationResult = {
    ran: false,
    degraded: false,
    mergeDuplicates: { merged: 0, llmDecisions: 0, failed: 0, skipped: 0 },
    pruneStale: { pruned: 0, preserved: 0 },
    strengthenPatterns: { synthesized: 0, patternsGenerated: 0 },
    generateInsights: { clustersProcessed: 0, insightsStored: 0 },
  };

  // Check configuration
  let config: SleepConsolidationConfig;
  try {
    config = await loadSleepConfig(projectRoot);
  } catch {
    config = { enabled: true };
  }

  if (!config.enabled) {
    return empty;
  }

  const tracker: LlmTracker = earlier.calls ?? { attempted: 0, answered: 0, allowed: callModels };
  const result: SleepConsolidationResult = {
    ran: true,
    degraded: false,
    mergeDuplicates: { merged: 0, llmDecisions: 0, failed: 0, skipped: 0 },
    pruneStale: earlier.pruneStale ?? { pruned: 0, preserved: 0 },
    strengthenPatterns: { synthesized: 0, patternsGenerated: 0 },
    generateInsights: { clustersProcessed: 0, insightsStored: 0 },
  };

  const failed = (step: string, err: unknown): void => {
    result.failedSteps ??= [];
    result.failedSteps.push({ step, error: err instanceof Error ? err.message : String(err) });
  };

  // Step 1: Merge duplicates
  try {
    result.mergeDuplicates = await stepMergeDuplicates(projectRoot, tracker, maxEnded);
  } catch (err) {
    // A doomed caller transaction: run no further step, so nothing more lands
    // in it, and let the caller roll it back (T14653).
    if (err instanceof SleepMergeAbortedError) throw err;
    console.warn('[sleep-consolidation] Step 1 (merge duplicates) failed:', err);
    result.mergeDuplicates.error = err instanceof Error ? err.message : String(err);
    failed('merge duplicates', err);
  }

  // Step 3: Strengthen patterns
  try {
    result.strengthenPatterns = await stepStrengthenPatterns(projectRoot, tracker, contextEngine);
  } catch (err) {
    console.warn('[sleep-consolidation] Step 3 (strengthen patterns) failed:', err);
    failed('strengthen patterns', err);
  }

  // Step 4: Generate insights
  try {
    result.generateInsights = await stepGenerateInsights(projectRoot, tracker, contextEngine);
  } catch (err) {
    console.warn('[sleep-consolidation] Step 4 (generate insights) failed:', err);
    failed('generate insights', err);
  }

  // Steps 5-7: Wave 6 Dreamer Upgrade — Bayesian surprisal + RPTree + specialists
  // Lazy-imported to keep test surface small and avoid breaking existing mocks.
  // Errors in any step are swallowed — dreamer upgrade must never abort consolidation.
  try {
    const dreamerResult = await runDreamerUpgrade(projectRoot);
    result.dreamerUpgrade = dreamerResult;
  } catch (err) {
    // T14748: keep the reason (e.g. E_BRAIN_STORE_MISSING) on the result.
    result.dreamerUpgradeError = err instanceof Error ? err.message : String(err);
    console.warn('[sleep-consolidation] Wave 6 dreamer upgrade failed:', err);
    failed('dreamer upgrade', err);
  }

  result.degraded = tracker.attempted > 0 && tracker.answered === 0;
  return result;
}

// ============================================================================
// Wave 6: Dreamer Upgrade — Steps 5-7
// ============================================================================

/**
 * Internal row type for fetching recent observations with embeddings.
 */
interface RawObsWithEmbedding {
  id: string;
  type: string;
  title: string | null;
  narrative: string | null;
  project: string | null;
  peer_id: string;
  source_session_id: string | null;
  embedding: Buffer | null;
  created_at: string | null;
}

/**
 * Run the Wave 6 dreamer upgrade:
 *   Step 5: Compute Bayesian surprisal scores for recent observations
 *   Step 6: Build RPTree from high-surprisal observations
 *   Step 7: Dispatch consolidation specialists in surprisal-priority order
 *
 * Gracefully degrades when:
 *   - No embeddings available → returns neutral scores, skips tree/specialists
 *   - No LLM backend → specialists no-op silently
 *   - Any step errors → logged, not thrown
 *
 * @param projectRoot - Project root for DB resolution.
 * @returns DreamerUpgradeResult with counts from each step.
 *
 * @task T1146
 */
async function runDreamerUpgrade(projectRoot: string): Promise<DreamerUpgradeResult> {
  const result: DreamerUpgradeResult = {
    surprisalScored: 0,
    treeNodesWritten: 0,
    treeObsAssigned: 0,
    specialistsCreated: 0,
    specialistsRan: 0,
    specialistsSkipped: 0,
  };

  // Lazy import to preserve vi.mock('../sleep-consolidation.js') test surface
  const [{ computeSurprisalBatch }, { buildSurprisalTree }, { dispatchSpecialists }] =
    await Promise.all([
      import('./surprisal.js'),
      import('./surprisal-tree.js'),
      import('./specialists.js'),
    ]);

  const { openProjectBrainNativeDb } = await import('../store/memory-sqlite.js');
  // T13066: resolve THIS project's store; the ambient lookup is null (or
  // another project's) when more than one project is open, e.g. the daemon.
  // T14748: a missing store throws E_BRAIN_STORE_MISSING naming the project,
  // which runSleepConsolidation records as `dreamerUpgradeError`, instead of
  // returning all-zero counts.
  const nativeDb = await openProjectBrainNativeDb(projectRoot);

  // Fetch recent observations (up to 100) with their current-model embeddings
  // (T13740: vectors of another model are not comparable). Registration is free.
  const { ensureEmbeddingProvider, getEmbeddingProvider } = await import('./brain-embedding.js');
  await ensureEmbeddingProvider(projectRoot);
  const rawObs = nativeDb
    .prepare(
      `SELECT o.id, o.type, o.title, o.narrative, o.project, o.peer_id,
              o.source_session_id, e.embedding, o.created_at
       FROM brain_observations o
       LEFT JOIN brain_embeddings e ON e.id = o.id AND e.model = ?
       WHERE (o.level IS NULL OR o.level = 'explicit')${memoryEligibilityClause('observations', 'o')}
       ORDER BY o.created_at DESC
       LIMIT 100`,
    )
    .all(getEmbeddingProvider()?.model ?? '') as unknown as RawObsWithEmbedding[];

  if (rawObs.length === 0) {
    return result;
  }

  // Step 5: Surprisal scoring
  const observationsForSurprisal = rawObs.map((r) => {
    let embedding: number[] | null = null;
    if (r.embedding instanceof Uint8Array || Buffer.isBuffer(r.embedding)) {
      const buf = r.embedding as Buffer;
      embedding = Array.from(new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4));
    }
    return { id: r.id, embedding };
  });

  const surprisalResults = computeSurprisalBatch(observationsForSurprisal, { db: nativeDb });
  result.surprisalScored = surprisalResults.length;

  // Step 6: RPTree from observations that have embeddings
  const obsWithEmbeddings = rawObs
    .filter((r) => r.embedding instanceof Uint8Array || Buffer.isBuffer(r.embedding))
    .map((r) => {
      const buf = r.embedding as Buffer;
      return {
        id: r.id,
        embedding: Array.from(new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4)),
      };
    });

  if (obsWithEmbeddings.length >= 2) {
    const treeResult = buildSurprisalTree(obsWithEmbeddings, { db: nativeDb });
    result.treeNodesWritten = treeResult.nodesWritten;
    result.treeObsAssigned = treeResult.obsAssigned;
  }

  // Step 7: Dispatch specialists
  const specialistObs = rawObs.map((r) => ({
    id: r.id,
    type: String(r.type ?? ''),
    title: r.title != null ? String(r.title) : null,
    narrative: r.narrative != null ? String(r.narrative) : null,
    project: r.project != null ? String(r.project) : null,
    peerId: String(r.peer_id ?? 'global'),
    sourceSessionId: r.source_session_id != null ? String(r.source_session_id) : null,
  }));

  const specialistResults = await dispatchSpecialists(specialistObs, surprisalResults, {
    db: nativeDb,
  });

  result.specialistsCreated = specialistResults.totalCreated;
  result.specialistsRan = specialistResults.specialists.filter((s) => !s.skipped).length;
  result.specialistsSkipped = specialistResults.totalSkipped;

  return result;
}
