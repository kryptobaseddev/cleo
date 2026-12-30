/**
 * BRAIN Vector Similarity Search
 *
 * Provides vector-based KNN search against brain_embeddings vec0 table.
 * Falls back gracefully when no embedding provider is registered or
 * sqlite-vec is unavailable.
 *
 * @task T5388
 * @epic T5149
 */

import type { MeaningSearchStatus } from '@cleocode/contracts/memory/search.js';
import { getBrainAccessor } from '../store/memory-accessor.js';
import { typedAll } from '../store/typed-query.js';
import {
  type EmbeddingProvider,
  embedText,
  getEmbeddingProvider,
  isEmbeddingAvailable,
} from './brain-embedding.js';
import { isLongLivedBrainHost } from './brain-host.js';
import type { BrainKnnRow } from './brain-row-types.js';
import { isCurrentMemoryEntry } from './eligibility.js';

// ============================================================================
// Types
// ============================================================================

/**
 * The `unavailable` reason when this process's SQLite library cannot load
 * extensions, so sqlite-vec never loads (T15378).
 */
export const SQLITE_WITHOUT_EXTENSIONS_REASON = 'SQLite built without extension loading';

export interface SimilarityResult {
  id: string;
  distance: number;
  type: string; // 'observation' | 'decision' | 'pattern' | 'learning'
  title: string;
  text: string;
}

// ============================================================================
// ID prefix -> table type
// ============================================================================

function parseIdPrefix(id: string): 'decision' | 'pattern' | 'learning' | 'observation' | null {
  if (id.startsWith('D-') || /^D\d/.test(id)) return 'decision';
  if (id.startsWith('P-') || /^P\d/.test(id)) return 'pattern';
  if (id.startsWith('L-') || /^L\d/.test(id)) return 'learning';
  if (id.startsWith('O-') || id.startsWith('O') || id.startsWith('CM-')) return 'observation';
  return null;
}

// ============================================================================
// Implementation
// ============================================================================

/** Vector search outcome: the hits, or why the vector layer could not answer. */
export interface SimilaritySearch {
  /** Hits ranked by distance (ascending); empty when unavailable. */
  results: SimilarityResult[];
  /** Set when the vector layer is unavailable, naming the missing piece (T13948). */
  unavailable?: string;
}

/**
 * Search for entries similar to a query string using vector similarity.
 *
 * Returns an empty array when the vector layer is unavailable; use
 * {@link searchSimilarWithStatus} to learn why.
 *
 * @param query - Text to find similar entries for
 * @param projectRoot - Project root directory
 * @param limit - Maximum results to return (default 10)
 * @returns Array of similar entries ranked by distance (ascending)
 */
export async function searchSimilar(
  query: string,
  projectRoot: string,
  limit?: number,
): Promise<SimilarityResult[]> {
  return (await searchSimilarWithStatus(query, projectRoot, limit)).results;
}

/**
 * Vector similarity search that reports an unavailable vector layer instead
 * of returning a silent empty list (T13948).
 *
 * 1. Embeds the query text via the registered embedding provider.
 * 2. Runs KNN query against brain_embeddings vec0 table.
 * 3. Joins with observation/decision/pattern/learning tables for full entries.
 *
 * @param query - Text to find similar entries for
 * @param projectRoot - Project root directory
 * @param limit - Maximum results to return (default 10)
 * @param provider - Embed with this one instead of the registered one (T16150).
 * @returns The hits, plus `unavailable` when no provider, vector, extension or
 *   embedding for the active model exists, or the KNN query failed.
 * @example
 * ```ts
 * const { results, unavailable } = await searchSimilarWithStatus('worktree', root, 10);
 * ```
 */
export async function searchSimilarWithStatus(
  query: string,
  projectRoot: string,
  limit?: number,
  provider?: EmbeddingProvider,
): Promise<SimilaritySearch> {
  if (!query?.trim()) return { results: [] };
  // T15378: the most basic missing piece comes first; no provider can fix it.
  const { sqliteExtensionLoadingUnsupported } = await import('../store/dual-scope-db.js');
  if (sqliteExtensionLoadingUnsupported()) {
    return { results: [], unavailable: SQLITE_WITHOUT_EXTENSIONS_REASON };
  }
  if (!provider && !isEmbeddingAvailable())
    return { results: [], unavailable: 'no embedding provider' };

  const maxResults = limit ?? 10;

  const model = (provider ?? getEmbeddingProvider())?.model;

  // Ensure brain.db is initialized
  const { getBrainDb, getBrainNativeDb, isBrainVecLoaded } = await import(
    '../store/memory-sqlite.js'
  );
  await getBrainDb(projectRoot);
  const nativeDb = getBrainNativeDb(projectRoot);
  if (!nativeDb) return { results: [], unavailable: 'BRAIN database unavailable' };

  // Require sqlite-vec for KNN queries
  if (!isBrainVecLoaded(projectRoot)) {
    return {
      results: [],
      unavailable: sqliteExtensionLoadingUnsupported()
        ? SQLITE_WITHOUT_EXTENSIONS_REASON
        : 'sqlite-vec extension not loaded',
    };
  }

  // An empty table cannot match, so do not load the embedding model for it (T15476).
  try {
    if (!nativeDb.prepare('SELECT 1 FROM brain_embeddings LIMIT 1').get()) {
      return { results: [], unavailable: `no embeddings stored for model ${model}` };
    }
  } catch (err) {
    return {
      results: [],
      unavailable: `vector query failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  // Embed the query text; only vectors of the same model are comparable (T13740).
  const queryVector = await (provider ? provider.embed(query) : embedText(query));
  if (!queryVector || !model) {
    return { results: [], unavailable: 'the embedding provider returned no vector' };
  }

  // Run KNN query against vec0 table
  let knnRows: BrainKnnRow[];
  try {
    const stmt = nativeDb.prepare(
      'SELECT id, distance FROM brain_embeddings WHERE embedding MATCH ? AND model = ? ORDER BY distance LIMIT ?',
    );
    knnRows = typedAll<BrainKnnRow>(
      stmt,
      new Float32Array(queryVector.buffer, queryVector.byteOffset, queryVector.length),
      model,
      maxResults,
    );
  } catch (err) {
    return {
      results: [],
      unavailable: `vector query failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  // KNN returns up to LIMIT rows whenever any vector of this model exists.
  if (knnRows.length === 0) {
    return { results: [], unavailable: `no embeddings stored for model ${model}` };
  }

  // Resolve each ID to its full entry
  const accessor = await getBrainAccessor(projectRoot);
  const results: SimilarityResult[] = [];

  for (const row of knnRows) {
    const entryType = parseIdPrefix(row.id);
    if (!entryType) continue;

    try {
      switch (entryType) {
        case 'observation': {
          const entry = await accessor.getObservation(row.id);
          if (entry && isCurrentMemoryEntry(entry)) {
            results.push({
              id: row.id,
              distance: row.distance,
              type: 'observation',
              title: entry.title,
              text: entry.narrative ?? entry.title,
            });
          }
          break;
        }
        case 'decision': {
          const entry = await accessor.getDecision(row.id);
          if (entry && isCurrentMemoryEntry(entry)) {
            results.push({
              id: row.id,
              distance: row.distance,
              type: 'decision',
              title: entry.decision,
              text: `${entry.decision} — ${entry.rationale}`,
            });
          }
          break;
        }
        case 'pattern': {
          const entry = await accessor.getPattern(row.id);
          if (entry && isCurrentMemoryEntry(entry)) {
            results.push({
              id: row.id,
              distance: row.distance,
              type: 'pattern',
              title: entry.pattern,
              text: `${entry.pattern} — ${entry.context}`,
            });
          }
          break;
        }
        case 'learning': {
          const entry = await accessor.getLearning(row.id);
          if (entry && isCurrentMemoryEntry(entry)) {
            results.push({
              id: row.id,
              distance: row.distance,
              type: 'learning',
              title: entry.insight,
              text: `${entry.insight} (source: ${entry.source})`,
            });
          }
          break;
        }
      }
    } catch {
      // Skip entries that fail to resolve
    }
  }

  return { results };
}

/**
 * Search by meaning in a process that has not loaded the model (T16150).
 *
 * The model costs about 0.2 s and 290 MB, so everything that can rule the search
 * out is checked first, the cheapest first. It is never downloaded, and it is not
 * registered: later writes of the process stay as they were (T13126).
 *
 * @param query - Text to find similar entries for
 * @param projectRoot - Project root directory
 * @param limit - Maximum results to return
 * @returns The hits and `used`, or why there are none. Never throws.
 * @task T16150
 */
export async function searchSimilarOnDemand(
  query: string,
  projectRoot: string,
  limit: number,
): Promise<SimilaritySearch & { status: MeaningSearchStatus }> {
  const without = (status: MeaningSearchStatus, unavailable: string) => ({
    status,
    results: [],
    unavailable,
  });
  try {
    const { loadConfig } = await import('../config.js');
    if ((await loadConfig(projectRoot)).brain?.embedding?.enabled === false)
      return without('disabled', 'brain.embedding.enabled is false');
    const { sqliteExtensionLoadingUnsupported } = await import('../store/dual-scope-db.js');
    if (sqliteExtensionLoadingUnsupported())
      return without('no-extensions', SQLITE_WITHOUT_EXTENSIONS_REASON);
    const { getBrainDb, getBrainNativeDb, isBrainVecLoaded } = await import(
      '../store/memory-sqlite.js'
    );
    await getBrainDb(projectRoot);
    if (!isBrainVecLoaded(projectRoot))
      return without('no-extensions', 'sqlite-vec extension not loaded');
    const db = getBrainNativeDb(projectRoot);
    if (!db) return without('failed', 'BRAIN database unavailable');
    // Most stores hold no vectors: find that out before a module is loaded for them.
    if (!db.prepare('SELECT 1 FROM main.brain_embeddings LIMIT 1').get())
      return without('no-vectors', 'no embeddings stored');
    const { LocalEmbeddingProvider, loadCachedModel } = await import('./embedding-local.js');
    const provider = new LocalEmbeddingProvider();
    const stored = db.prepare('SELECT 1 FROM main.brain_embeddings WHERE model = ? LIMIT 1');
    if (!stored.get(provider.model))
      return without('no-vectors', `no embeddings stored for model ${provider.model}`);
    if (!(await loadCachedModel()))
      return without(
        'model-not-cached',
        'the embedding model is not on this machine, and a search never downloads it',
      );
    const found = await searchSimilarWithStatus(query, projectRoot, limit, provider);
    return { status: found.unavailable ? 'failed' : 'used', ...found };
  } catch (error) {
    return without('failed', error instanceof Error ? error.message : String(error));
  }
}

/**
 * An entry further than this from the question is not shown for its meaning (T16150).
 * L2 distance of Xenova/all-MiniLM-L6-v2@onnx-sha256:759c3cd2b7fe:fp32; another model
 * needs its own. Chosen by scripts/bench/memory-meaning-distance.mjs on half of its
 * questions. On the other half 11 of 15 answers were kept, and 2 of 15 questions
 * without an answer still showed an entry (all 15 without a limit).
 */
export const MEANING_DISTANCE = 1.1893;

/**
 * Whether searches of this process use the registered embedding provider: always in a
 * long-lived host, elsewhere only once something registered one (T16150).
 *
 * @returns `false` in a process that would have to load the model for a search.
 * @task T16150
 */
export function searchesWithProvider(): boolean {
  return isLongLivedBrainHost() || isEmbeddingAvailable();
}

/**
 * The vector part of a search whose words were looked up first (T16150).
 *
 * A process with a provider searches the vectors as it always did. Any other loads the
 * model only when the words found too little, and keeps only what is near enough.
 *
 * @param query - Text to find similar entries for
 * @param projectRoot - Project root directory
 * @param limit - Maximum results to return
 * @param wordsFoundEnough - Whether the words found more than weak matches.
 * @returns The hits, with `unavailable` as in {@link searchSimilarWithStatus}, and
 *   `status` in a process without a provider. Never throws.
 * @example
 * ```ts
 * const near = await searchSimilarAfterWords('worktree', root, 10, words.length > 0);
 * ```
 * @task T16150
 */
export async function searchSimilarAfterWords(
  query: string,
  projectRoot: string,
  limit: number,
  wordsFoundEnough: boolean,
): Promise<SimilaritySearch & { status?: MeaningSearchStatus }> {
  if (searchesWithProvider()) {
    try {
      return await searchSimilarWithStatus(query, projectRoot, limit);
    } catch (error) {
      return { results: [], unavailable: error instanceof Error ? error.message : String(error) };
    }
  }
  if (wordsFoundEnough) return { status: 'not-needed', results: [] };
  const near = await searchSimilarOnDemand(query, projectRoot, limit);
  return { ...near, results: near.results.filter((hit) => hit.distance <= MEANING_DISTANCE) };
}
