/**
 * One ranked recall list across the four BRAIN tables (T13948).
 *
 * FTS5 BM25 scores are per-index, so a decision's score and an observation's
 * score cannot be compared. The previous answer was a round-robin interleave:
 * every `memory find` came back D,P,L,O,D,P,L,O — a fixed per-type quota with
 * no notion of age or authorship, so a May LLM restatement held the same slot
 * as an October owner decision.
 *
 * Here each FTS hit scores `rankWeight × recencyWeight × sourceWeight`:
 *
 * - **rankWeight** `1 / (1 + rank)` keeps each table's BM25 order;
 * - **recencyWeight** decays from 1 to a floor of 0.5 with a
 *   {@link RECENCY_HALF_LIFE_DAYS}-day half-life, so old rows lose ties but are
 *   never buried outright;
 * - **sourceWeight** ranks provenance: owner > task outcome > agent >
 *   speculative ({@link SOURCE_WEIGHTS}).
 *
 * Hits that match the words equally are ordered by {@link weighMatch}, the rule
 * of the budgeted retrieval, and by date and source only when it ties (T16285).
 * Equal are hits of one table with the same BM25 score, and hits of two tables
 * that hold the same place in theirs. Quality thus never lifts a weaker word
 * match above a better one, while the budgeted retrieval counts all text matches
 * as equal.
 *
 * The result is the FTS source list for RRF fusion with the vector and graph
 * sources.
 *
 * Code placed in `packages/core/` per Package-Boundary Check — verified against AGENTS.md.
 *
 * @module memory/recall-ranking
 * @task T13948
 */

import type { BrainMemorySearchResult, RrfHit } from './brain-search.js';

/** Days for the recency bonus to halve. */
export const RECENCY_HALF_LIFE_DAYS = 60;

/** Weight per `source_confidence` value; unknown values rank as `agent`. */
export const SOURCE_WEIGHTS: Readonly<Record<string, number>> = {
  owner: 1,
  'task-outcome': 0.85,
  agent: 0.7,
  speculative: 0.4,
};

/** Share of each match signal in a budgeted retrieval score, before quality multiplies it. */
export const MATCH_WEIGHTS = { text: 0.5, vector: 0.4, graph: 0.1 } as const;

/** The quality a memory without a stored score counts as, in every ranking. */
export const UNSCORED_QUALITY = 0.5;

/** What any text match counts before its weight: BM25 gives no value from 0 to 1. */
export const TEXT_MATCH = 0.5;

/** Added for a memory updated in the last {@link RECENT_DAYS} days: as much as 0.2 of quality. */
const RECENT_BONUS = 0.05;
const RECENT_DAYS = 7;

const MS_PER_DAY = 86_400_000;

/**
 * Provenance and date fields a memory row may carry. FTS rows come from
 * `SELECT *`, so at runtime they carry the snake_case column names.
 */
export interface RankableRow {
  created_at?: string | null;
  extracted_at?: string | null;
  source_confidence?: string | null;
  decided_by?: string | null;
  createdAt?: string | null;
  extractedAt?: string | null;
  sourceConfidence?: string | null;
  decidedBy?: string | null;
  qualityScore?: number | null;
  updatedAt?: string | null;
}

/**
 * The oldest `updated_at` that still earns the bonus for a recent update.
 *
 * @param nowMs - Clock, injectable for tests.
 * @returns A date in the form SQLite stores.
 */
export function recentSince(nowMs: number = Date.now()): string {
  return new Date(nowMs - RECENT_DAYS * MS_PER_DAY).toISOString().replace('T', ' ').slice(0, 19);
}

/**
 * Weigh a match by stored quality and a recent update. The one rule for this,
 * in `cleo context pull` and `cleo memory find`.
 *
 * @param match - How well the query matched, after {@link MATCH_WEIGHTS}.
 * @param row - The stored quality and last update.
 * @param since - From {@link recentSince}.
 * @returns The weighted score.
 */
export function weighMatch(
  match: number,
  row: Pick<RankableRow, 'qualityScore' | 'updatedAt'>,
  since: string,
): number {
  const recent = row.updatedAt && row.updatedAt >= since;
  return match * (row.qualityScore ?? UNSCORED_QUALITY) + (recent ? RECENT_BONUS : 0);
}

/**
 * {@link weighMatch} of a text match as SQL, for an ORDER BY before a LIMIT.
 *
 * @param tableAlias - Alias of the memory table.
 * @param since - From {@link recentSince}.
 * @returns A SQL expression.
 */
export function weighMatchSql(tableAlias: string, since: string): string {
  return `(COALESCE(${tableAlias}.quality_score, ${UNSCORED_QUALITY}) * ${TEXT_MATCH * MATCH_WEIGHTS.text} + CASE WHEN ${tableAlias}.updated_at >= '${since}' THEN ${RECENT_BONUS} ELSE 0 END)`;
}

/** Kept beside the rows, so that no search result shows it. */
const matchRanks = new WeakMap<object, number>();

/**
 * Record a searched row's place by word match alone: equal matches share the
 * place of the first of them.
 *
 * @param row - The row as the search returns it.
 * @param rank - 0-based place in its table.
 */
export function setMatchRank(row: object, rank: number): void {
  matchRanks.set(row, rank);
}

/** Kept beside the rows, like the ranks. */
const matchScores = new WeakMap<object, number>();

/**
 * Record how well a searched row matches the words, on one scale for all tables (T16941).
 *
 * @param row - The row as the search returns it.
 * @param score - From {@link scoreTexts}.
 */
export function setMatchScore(row: object, score: number): void {
  matchScores.set(row, score);
}

/** BM25 with its usual constants: how fast a repeated word stops counting, and how much length costs. */
const BM25 = { k: 1.2, b: 0.75 } as const;

/**
 * Score texts by the words of a query with BM25 over all of them together (T16941). The tables have
 * an index each, and their own scores and places do not compare: the first hit of every table was
 * worth the same, however weak it was.
 *
 * @param query - The query.
 * @param texts - The texts found, of every table.
 * @param holders - In how many stored rows each word of the query stands, by word.
 * @param stored - How many rows are stored.
 * @returns A score for each text.
 * @example
 * ```ts
 * scoreTexts('tag rules', ['tag rules', 'rules'], new Map([['tag', 2], ['rules', 9]]), 100);
 * ```
 */
export function scoreTexts(
  query: string,
  texts: readonly string[],
  holders: ReadonlyMap<string, number>,
  stored: number,
): number[] {
  const asked = [...new Set(indexWords(query))];
  const words = texts.map(indexWords);
  const mean = words.reduce((sum, { length }) => sum + length, 0) / (texts.length || 1);
  return words.map((held) =>
    asked.reduce((score, word) => {
      const times = held.filter((other) => other === word || samePlural(word, other)).length;
      if (!times) return score;
      const rows = holders.get(word) ?? 1;
      const rare = Math.log(1 + (stored - rows + 0.5) / (rows + 0.5));
      const length = 1 - BM25.b + (BM25.b * held.length) / mean;
      return score + (rare * times * (BM25.k + 1)) / (times + BM25.k * length);
    }, 0),
  );
}

/**
 * How much of a question a title holds: 2 the question as it stands, 1 all its words, else 0. The
 * one rule for what leads a list whatever the texts say (T14930, T16941).
 *
 * @param query - The question.
 * @param title - The title of an entry.
 * @returns 0, 1 or 2; at most 1 for a question of one word.
 * @example
 * ```ts
 * titleHolds('tag rules', 'Our tag rules'); // 2
 * titleHolds('tag rules', 'Rules for a tag'); // 1
 * ```
 */
export function titleHolds(query: string, title: string): 0 | 1 | 2 {
  const phrase = query.trim().toLowerCase().replace(/\s+/g, ' ');
  if (phrase.includes(' ') && title.toLowerCase().includes(phrase)) return 2;
  const held = indexWords(title);
  const asked = questionWords(query).flatMap(indexWords);
  return asked.length > 0 && asked.every((word) => held.some((w) => w.startsWith(word))) ? 1 : 0;
}

/**
 * How strongly age counts beside the common score: only enough to settle what is nearly equal. With
 * full strength a newer entry with an untrue source passed the right one in 3 of 18 questions, and
 * real searches got worse; places lie further apart, so there age keeps its full strength (T16941).
 */
const AGE = 0.1;

/** A word and its regular plural, as the full-text query takes them. */
const samePlural = (a: string, b: string): boolean =>
  (a.length > 3 && b === `${a}s`) || (b.length > 3 && a === `${b}s`);

/** An FTS hit with its cross-table score. */
export interface RankedFtsHit extends RrfHit {
  /** Row date (`created_at`, or `extracted_at` for patterns); empty when unknown. */
  date: string;
  /** `rankWeight × recencyWeight × sourceWeight`. */
  score: number;
}

/**
 * Recency multiplier in [0.5, 1].
 *
 * @param date - Stored SQLite or ISO date; unparseable or missing dates get the floor.
 * @param nowMs - Clock, injectable for tests.
 * @returns 1 for a row written now, halving its bonus every {@link RECENCY_HALF_LIFE_DAYS} days.
 * @example
 * ```ts
 * recencyWeight('2026-10-23 00:00:00', Date.parse('2026-10-23T00:00:00Z')); // 1
 * ```
 */
export function recencyWeight(date: string | null | undefined, nowMs: number): number {
  if (!date) return 0.5;
  const ms = Date.parse(date.includes('T') ? date : `${date.replace(' ', 'T')}Z`);
  if (Number.isNaN(ms)) return 0.5;
  const ageDays = Math.max(0, (nowMs - ms) / MS_PER_DAY);
  return 0.5 + 0.5 * 0.5 ** (ageDays / RECENCY_HALF_LIFE_DAYS);
}

/**
 * Provenance multiplier: an owner-decided decision counts as owner-sourced.
 *
 * @param row - Memory row with optional `source_confidence` / `decided_by`.
 * @returns A weight from {@link SOURCE_WEIGHTS}.
 * @example
 * ```ts
 * sourceWeight({ source_confidence: 'speculative' }); // 0.4
 * ```
 */
export function sourceWeight(row: RankableRow): number {
  if ((row.decided_by ?? row.decidedBy) === 'owner') return SOURCE_WEIGHTS.owner ?? 1;
  const source = row.source_confidence ?? row.sourceConfidence ?? 'agent';
  return SOURCE_WEIGHTS[source] ?? SOURCE_WEIGHTS.agent ?? 0.7;
}

/** Date of a memory row: `extracted_at` for patterns, `created_at` otherwise. */
function rowDate(row: RankableRow): string {
  return row.created_at ?? row.createdAt ?? row.extracted_at ?? row.extractedAt ?? '';
}

/**
 * Merge per-table FTS results into one list ranked by recency and source;
 * equal word matches are ordered by {@link weighMatch}.
 *
 * @param fts - Per-table rows, each already BM25-ordered.
 * @param nowMs - Clock, injectable for tests.
 * @returns Every hit once, best first.
 * @example
 * ```ts
 * const ranked = rankFtsAcrossTables(await searchBrain(root, 'worktree'), Date.now());
 * ```
 */
export function rankFtsAcrossTables(
  fts: BrainMemorySearchResult,
  nowMs: number = Date.now(),
): RankedFtsHit[] {
  const lists: Array<Array<{ row: RankableRow; hit: RrfHit }>> = [
    fts.decisions.map((d) => ({
      row: d,
      hit: {
        id: d.id,
        type: 'decision',
        title: d.decision,
        text: `${d.decision} — ${d.rationale}`,
      },
    })),
    fts.patterns.map((p) => ({
      row: p,
      hit: { id: p.id, type: 'pattern', title: p.pattern, text: `${p.pattern} — ${p.context}` },
    })),
    fts.learnings.map((l) => ({
      row: l,
      hit: {
        id: l.id,
        type: 'learning',
        title: l.insight,
        text: `${l.insight} (source: ${l.source})`,
      },
    })),
    fts.observations.map((o) => ({
      row: o,
      hit: { id: o.id, type: 'observation', title: o.title, text: o.narrative ?? o.title },
    })),
  ];
  const since = recentSince(nowMs);
  const queues = lists.map((list) => {
    // Equal word matches, best first; `lead` is the best score among them.
    const groups = new Map<number, { lead: number; members: WeighedHit[] }>();
    for (const [index, { row, hit }] of list.entries()) {
      const rank = matchRanks.get(row) ?? index;
      const date = rowDate(row);
      // One scale for all tables where the search gave it; else the place in the own table.
      const common = matchScores.get(row);
      const match = common ?? 1 / (1 + rank);
      const age = recencyWeight(date, nowMs) ** (common === undefined ? 1 : AGE);
      const score = match * age * sourceWeight(row);
      const weight = weighMatch(TEXT_MATCH * MATCH_WEIGHTS.text, row, since);
      const group = groups.get(rank) ?? { lead: 0, members: [] };
      group.lead = Math.max(group.lead, score);
      group.members.push({ hit: { ...hit, date, score }, rank, weight });
      groups.set(rank, group);
    }
    return [...groups.values()]
      .sort((a, b) => b.lead - a.lead)
      .flatMap(({ lead, members }) =>
        members.sort(byWeight).map((member) => ({ ...member, lead })),
      );
  });

  // Merge the tables from their heads: the best score names the place that is
  // next, and the heads that hold the same place are equal word matches.
  const next = queues.map(() => 0);
  const ranked: RankedFtsHit[] = [];
  for (;;) {
    const heads = queues.flatMap((queue, table) => {
      const head = queue[next[table] ?? 0];
      return head ? [{ ...head, table }] : [];
    });
    const [first] = heads.sort((a, b) => b.lead - a.lead);
    if (!first) return ranked;
    const [best = first] = heads.filter(({ rank }) => rank === first.rank).sort(byWeight);
    ranked.push(best.hit);
    next[best.table] = (next[best.table] ?? 0) + 1;
  }
}

/** A hit with its place by word match and its {@link weighMatch} score. */
interface WeighedHit {
  hit: RankedFtsHit;
  rank: number;
  weight: number;
}

function byWeight(a: WeighedHit, b: WeighedHit): number {
  return b.weight - a.weight || b.hit.score - a.hit.score;
}

/** Exclude common question framing from partial suggestions only. */
export function isQuestionFiller(word: string): boolean {
  return /^(?:a|an|and|are|can|could|did|do|does|for|from|had|has|have|how|i|in|into|is|it|its|my|of|on|or|our|should|the|their|this|that|to|use|using|was|we|were|what|when|where|which|who|why|will|with|without|would|you|your)$/.test(
    word,
  );
}

const wordsOf = (text: string) =>
  text.toLowerCase().match(/(?:[\p{L}\p{N}]|[\u0300-\u036f])+/gu) ?? [];

/**
 * A word as SQLite's unicode61 tokenizer indexes it by default: a Latin letter loses its
 * one accent (é is e). Two accents (ế) stay, and so do й, ё and Greek accents.
 */
const foldWord = (word: string) =>
  word.replace(/[\u0300-\u036f]/g, '').replace(/\P{ASCII}/gu, (letter) => {
    const [base = '', ...marks] = letter.normalize('NFD');
    return marks.length === 1 && /[a-z]/.test(base) ? base : letter;
  });

/** The words of a text as the full-text indexes hold them. */
export const indexWords = (text: string): string[] => wordsOf(text).map(foldWord);

/**
 * The words of a query that a text can be compared by (T16268): framing, words
 * under three letters and the type name "lesson" say nothing about the subject.
 * A regular plural loses its s, as a full-text search also accepts the singular.
 * The accents stay, because an index folds the words that it is asked for itself.
 */
export function questionWords(query: string): string[] {
  const words = wordsOf(query)
    .filter((word) => word.length >= 3 && !/^lessons?$/.test(word) && !isQuestionFiller(word))
    .map((word) =>
      /^[a-z]{4,}s$/.test(word) && !/(ss|us|is|ies)$/.test(word) ? word.slice(0, -1) : word,
    );
  return [...new Set(words)];
}

/**
 * Below this share of the question's words in the best hit, partial hits are a weak
 * match (T16268). On the tuning half of
 * scripts/bench/memory-evidence.json the entries that were right held 3/4 or
 * more and the best of the unrelated ones 3/5. This lies between, so a question
 * of three words may miss one. The held-out half has been read since: do not tune on
 * these questions again.
 */
const ANSWER_WORD_SHARE = 2 / 3;

/**
 * Whether hits are only a weak match for the question: the one rule for `memory find`
 * and for whether a search needs the vectors (T16268, T16150).
 *
 * @param words - The {@link questionWords}.
 * @param best - How many of them the best hit holds.
 * @param allPartial - Whether the search found every hit by some of the words only.
 * @returns `true` when no hit matched whole and the best holds none of the words, or too
 *   few of several.
 */
export function isWeakMatch(words: readonly string[], best: number, allPartial: boolean): boolean {
  return allPartial && words.length > 0 && best / words.length < ANSWER_WORD_SHARE;
}

/** How many of {@link questionWords} a text holds. As in the search, a word may go on. */
export function countWordsHeld(words: readonly string[], text: string): number {
  const held = wordsOf(text).map(foldWord);
  return words.map(foldWord).filter((word) => held.some((other) => other.startsWith(word))).length;
}
