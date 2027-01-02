/**
 * BRAIN compact-search wire shapes.
 *
 * Canonical home for the parameters and result types of the public
 * `searchBrainCompact` operation — Layer 1 of CLEO's 3-layer BRAIN retrieval
 * pattern (search → timeline → fetch). Returns index-level hits (~50 tokens
 * per result) so agents can scan a wide candidate set cheaply before drilling
 * into a specific entry.
 *
 * Promoted from `packages/core/src/memory/brain-retrieval.ts` to
 * `@cleocode/contracts` in Phase 0e of SG-ARCH-SOLID
 * (E-CONTRACTS-FOUNDATION) so the Studio + CLI + downstream consumers can
 * depend on the shape without importing core. Unblocks the
 * `brain-retrieval.ts` god-module split tracked under E-CORE-DECOMP
 * (T9834).
 *
 * @since SG-ARCH-SOLID Saga T9831 · E-CONTRACTS-FOUNDATION T9832 · T9956 (Phase 0e)
 * @see Layer 2: {@link ./timeline.ts}
 * @see Layer 3: {@link ./fetch.ts}
 */

// ── MemoryScope ─────────────────────────────────────────────────────

/**
 * Which store a BRAIN entry lives in: the project `cleo.db`, or the global
 * `cleo.db` (the main brain, synced on the account's `home:<user>` stream).
 *
 * @task T13720
 */
export type MemoryScope = 'project' | 'global';

// ── BrainCompactHit ─────────────────────────────────────────────────

/**
 * Single compact hit returned by `searchBrainCompact`.
 *
 * Minimal projection of a BRAIN table row designed for cheap scanning —
 * the full payload is fetched on demand via `fetchBrainEntries` (Layer 3).
 *
 * @since SG-ARCH-SOLID Saga T9831 · E-CONTRACTS-FOUNDATION T9832 · T9956 (Phase 0e)
 */
export interface BrainCompactHit {
  /**
   * One of the stored entries nearest to the question by meaning (T16150), within a
   * measured distance. This alone does not show that the entry answers it.
   */
  byMeaning?: true;
  /** Partial lexical evidence, including a disjunctive full-text hit or a suggested lesson. */
  partial?: true;
  /** Obsolete decision IDs matching the query whose explicit supersededBy chain resolves to this current hit. */
  matchedHistoricalIds?: string[];
  /** The further wording that found this hit (T16940); absent when the question itself found it. */
  foundBy?: string;
  /** Entry identifier (e.g. `D-arch-001`, `P-feat-042`). */
  id: string;
  /** Source that produced the hit: a BRAIN table, or `doc` for the docs store (T14152). */
  type: 'decision' | 'pattern' | 'learning' | 'observation' | 'doc';
  /** A decision search matched an observation by category, not a formal decision. */
  observationType?: 'decision';
  /** Stored observation verification flag. Does not imply a decision was accepted. */
  verified?: boolean;
  /** Display title for the entry. */
  title: string;
  /** ISO 8601 creation date. */
  date: string;
  /** Legacy relevance score (BM25-only path); omit when `rrfScore` is set. */
  relevance?: number;
  /**
   * RRF-fused score: sum of 1/(rank+60) across all retrieval sources.
   * Present only when the RRF path is used (`useRRF=true`, default).
   * Higher = stronger match. Comparable across results in the same query.
   */
  rrfScore?: number;
  /**
   * BM25-derived score, min-max normalized to [0, 1] across the result set.
   * 1.0 = best BM25 rank in this query, 0.0 = worst (or not found via FTS).
   * Present only when the RRF path is used and at least one FTS result exists.
   */
  bm25Score?: number;
  /**
   * Progressive-disclosure directives for follow-up operations.
   *
   * Maps follow-up keys (e.g. `fetch`, `timeline`) to suggested CLI commands.
   * `Record<string, string>` mirrors the runtime `NextDirectives` alias used
   * by `@cleocode/core`'s `mvi-helpers`.
   */
  _next?: Record<string, string>;
  /** Store the hit came from; absent means the project store (T13720). */
  scope?: MemoryScope;
  /**
   * Current docs linked to this decision (`docs link-decision`), each resolved
   * past any supersession; never a superseded doc (T14110).
   */
  docs?: string[];
  /**
   * On a `doc` hit: slug of the superseded doc the query matched, which this
   * current doc replaces (T14152).
   */
  replaces?: string;
}

// ── SearchBrainCompactParams ────────────────────────────────────────

/**
 * Parameters for `searchBrainCompact`.
 *
 * @since SG-ARCH-SOLID Saga T9831 · E-CONTRACTS-FOUNDATION T9832 · T9956 (Phase 0e)
 */
export interface SearchBrainCompactParams {
  /** Include partial lexical matches and label them in the result. */
  includePartial?: boolean;
  /** Explicitly include superseded and invalidated records for historical retrieval. */
  includeHistory?: boolean;
  /** Free-text query (FTS5 + optional vector recall). */
  query: string;
  /** Maximum number of hits to return (caller-bounded). */
  limit?: number;
  /** Restrict the search to a subset of BRAIN tables. */
  tables?: Array<'decisions' | 'patterns' | 'learnings' | 'observations'>;
  /** ISO 8601 lower-bound date filter (inclusive). */
  dateStart?: string;
  /** ISO 8601 upper-bound date filter (inclusive). */
  dateEnd?: string;
  /** T418: filter results to observations produced by a specific agent (Wave 8 mental models). */
  agent?: string;
  /**
   * When true (default), use Reciprocal Rank Fusion to combine FTS5 and
   * vector search results for higher recall and better ranking.
   * When false, fall back to FTS5-only search (faster, no embeddings needed).
   */
  useRRF?: boolean;
  /**
   * T1085: Peer ID filter for CANT agent memory isolation (PSYCHE Wave 2).
   *
   * When provided, search results are scoped to entries where:
   *   `peer_id = peerId OR peer_id = 'global'`
   *
   * When omitted, all entries are returned — backward-compatible behavior.
   */
  peerId?: string;
  /**
   * T1085: When true (default when peerId is provided), include entries with
   * `peer_id = 'global'` alongside the peer-specific entries.
   *
   * Set to false for strict per-peer isolation (no global pool bleed-through).
   */
  includeGlobal?: boolean;
  /**
   * T1900: ranking mode.
   *
   * - `recency`  — ORDER BY created_at DESC, no BM25/RRF contribution.
   *                Use for recentObservations / recentLearnings where
   *                chronological freshness matters more than textual match.
   * - `lexical`  — FTS5 BM25 only (useRRF=false legacy path).
   * - `hybrid`   — Reciprocal Rank Fusion (default, useRRF=true path).
   *
   * @default 'hybrid'
   */
  mode?: 'recency' | 'lexical' | 'hybrid';
  /**
   * T1900: ISO 8601 timestamp lower-bound filter (inclusive).
   *
   * When provided, only rows with `created_at >= since` are returned.
   * Applies to all modes including recency. Useful with `mode=hybrid`
   * (e.g., `since=<30d>`) to limit pattern staleness.
   *
   * When omitted, no lower-bound date filter is applied.
   */
  since?: string;
}

/** What became of the search by meaning; see {@link SearchBrainCompactResult.meaningSearch}. */
export type MeaningSearchStatus =
  | 'used'
  | 'not-needed'
  | 'exact-only'
  | 'unsupported'
  | 'disabled'
  | 'no-extensions'
  | 'no-vectors'
  | 'model-not-cached'
  | 'failed';

// ── SearchBrainCompactResult ────────────────────────────────────────

/**
 * Result envelope returned by `searchBrainCompact`.
 *
 * @since SG-ARCH-SOLID Saga T9831 · E-CONTRACTS-FOUNDATION T9832 · T9956 (Phase 0e)
 */
export interface SearchBrainCompactResult {
  /** Eligible partial candidates observed in the bounded pool, before final ranking. */
  partialMatches?: {
    atLeast: number;
    included: boolean;
    flag: '--include-partial';
    parameter: 'includePartial';
  };
  /**
   * `memory find` only: how many of the question's words the best returned hit
   * holds in its stored text (T16268). Common words and words under three letters
   * are not counted. Absent without hits, or when the texts could not be read. With further
   * wordings the one whose words are held best is counted, and `wording` names it unless it is
   * the question (T16940).
   */
  wordsCovered?: { best: number; of: number; wording?: string };
  /**
   * `memory find` only: the search found every returned hit by some of the
   * words only, and none holds enough of them, or hits were found by meaning (T16150), so ask again in other words or treat the hits as unproven (T16268). An answer in
   * other words is marked too. Its absence proves nothing: words cannot tell a
   * missing detail or a missing source.
   */
  weakMatch?: true;
  /**
   * `memory find` only: the question found nothing as it was written, so these words
   * were replaced by the nearest stored ones and the hits answer that (T16467).
   * `wordsCovered` still counts the words as they were asked. Looked at are the first
   * 100,000 words of each project index and the start (4,000 characters) of the 2,000
   * newest main-brain entries; questions of more than ten such words are left alone.
   */
  searchedInstead?: Array<{ word: string; used: string }>;
  /**
   * Whether stored vectors were searched after the words (T16150).
   * - `used`: yes. Where the model was loaded for this question, hits that came of it
   *   carry `byMeaning`; a process with an embedding provider, such as a long-running
   *   host, ranks them with the others unmarked.
   * - `not-needed`: the words found enough, so the model was not loaded.
   * - `exact-only`: the caller did not allow partial matches.
   * - `unsupported`: lessons, docs, history or one agent alone are searched by words only.
   * - `disabled`: `brain.embedding.enabled` is false.
   * - `no-extensions`: SQLite cannot load sqlite-vec here.
   * - `no-vectors`: nothing is stored for the model.
   * - `model-not-cached`: the model is not on this machine; a one-shot process never downloads it.
   * - `failed`: the model was not ready, or it or the query failed.
   *
   * The CLI adds a warning with the exact reason when the vectors could not be searched.
   * Absent when `searchBrainCompact` was asked by date, by words alone, for one agent or
   * for history, or without a question. A caller that passes on only the hits loses it.
   */
  meaningSearch?: MeaningSearchStatus;
  /** Ordered compact hits (best match first). */
  results: BrainCompactHit[];
  /** Total number of matches before `limit` truncation. */
  total: number;
  /** Attempted memory stores that could not be read. An empty page can be inconclusive. */
  unavailableScopes?: MemoryScope[];
  /** With `unavailableScopes`: how to check each unreadable store (T15659). */
  fix?: string;
  /** Approximate token cost of the returned payload (~chars/4). */
  tokensEstimated: number;
  /**
   * For each task the query names (or a decision hit's task), the task's
   * current docs; superseded docs are replaced by their current doc (T14110).
   */
  taskDocs?: Array<{ taskId: string; docs: string[] }>;
  /**
   * Set when `memory find` matched more hits than its limit (T14930): the
   * merged hits were ranked and cut to `shown`, and `total` is `matched`.
   */
  truncated?: MemoryFindTruncation;
}

/**
 * The truncation notice `memory find` returns when a broad query matched more
 * hits than its limit (T14930).
 *
 * @task T14930
 */
export interface MemoryFindTruncation {
  /** Hits returned. */
  shown: number;
  /**
   * Hits read across every source before the cut: a lower bound, since each
   * source reads only one hit past the limit.
   */
  matched: number;
  /** How to see the rest: a narrower query, `--type`, or a higher `--limit`. */
  notice: string;
}
