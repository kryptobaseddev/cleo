/**
 * What a comparison of a memory store with its finished AKB export is asked and
 * reports (T16245). It names rows by graph id, such as `decision:D001`, and
 * never holds their text.
 *
 * Types only (arch gate 10): no runtime values are exported from here.
 *
 * @task T16245
 * @epic T14723
 * @module memory/akb-compare
 */

import type { MemoryProofReport } from './backend.js';

/**
 * What is asked of both sides.
 *
 * @task T16245
 */
export interface MemoryQuestions {
  /** Ids of decisions, patterns, learnings and observations. */
  readonly fetch: readonly string[];
  /** Graph ids whose outgoing edges are followed one step. */
  readonly neighbours: readonly string[];
  /** Graph ids whose edges are followed three steps, both ways. */
  readonly trace: readonly string[];
  /** Words to search for. */
  readonly find: readonly string[];
}

/**
 * How the plan of the export sees a row: carried and in force, replaced or
 * ended; `private` when it was held back, for whatever reason; `deleted` when
 * the store has no such row.
 *
 * @task T16245
 */
export type MemoryRowKind = 'carried' | 'replaced' | 'ended' | 'deleted' | 'private';

/**
 * How the answers about rows of one kind compare.
 *
 * @task T16245
 */
export interface MemoryAnswerTally {
  /** Rows on which both sides agree, also that there is none. */
  readonly same: number;
  /** AKB does not answer with it. */
  readonly missing: readonly string[];
  /** Only AKB answers with it. */
  readonly extra: readonly string[];
  /** Another text, or AKB shows it as current when it is not, or the reverse, or leads elsewhere. */
  readonly changed: readonly string[];
  /** Both answer with it, at another place. */
  readonly misplaced: readonly string[];
  /** Held back, or reached only over what was held back. This is no fault. */
  readonly staysInSqlite: readonly string[];
}

/**
 * The tally of one kind of question, for each kind of row.
 *
 * @task T16245
 */
export type MemoryAnswerTallies = Readonly<Record<MemoryRowKind, MemoryAnswerTally>>;

/**
 * How the first ten answers to one search compare. They are never called equal.
 * It stands where the question stood, whose words are not repeated here.
 *
 * @task T16245
 */
export interface MemoryFindComparison {
  /** Found by both, each with its place, the first being 1. */
  readonly overlap: ReadonlyArray<{
    readonly name: string;
    readonly sqlite: number;
    readonly akb: number;
  }>;
  /** Found by SQLite alone. `closed` ones were closed to ordinary readers by the plan, on purpose. */
  readonly misses: ReadonlyArray<{ readonly name: string; readonly closed: boolean }>;
  /** Found by AKB alone. */
  readonly extras: readonly string[];
  /**
   * What AKB found and an ordinary reader may not see by the plan, or not in this
   * space, with the saved index or without, wherever it stood: by graph id, by key,
   * or by space and key. Any fails the comparison.
   */
  readonly disclosed: readonly string[];
  /**
   * What AKB found, with the saved index or without, that did not apply when the snapshot was
   * taken, or came with another kind, title or snippet than it has now: by graph id or key. Any
   * fails the comparison.
   */
  readonly outdated: readonly string[];
  /** Found by SQLite, and held back. */
  readonly staysInSqlite: readonly string[];
}

/**
 * How a saved search index served: `used`, `bypassed` and `rejected` as AKB reports it
 * for each search, and `missing` as the comparison finds it.
 *
 * @task T16245
 */
export interface MemoryIndexUse {
  /** Searches it answered, also with no hit. */
  readonly used: number;
  /** Searches that AKB answers without any index. */
  readonly bypassed: number;
  /** Searches for which it did not fit, or could not be read, so that AKB searched the store. */
  readonly rejected: number;
  /** Searches without one, as no file lies beside the export. */
  readonly missing: number;
  /**
   * Places of the questions whose whole answer, by space, key and order, is another
   * with it than without it. AKB tests that both are equal, and a finished export
   * does not change under its index, so any fails the comparison.
   */
  readonly differing: readonly number[];
  /** Places of the questions with the same answer and other scores. This is no fault. */
  readonly rescored: readonly number[];
}

/**
 * Milliseconds spent on each side, single runs. They say nothing about quality.
 *
 * @task T16245
 */
export interface MemoryCompareTiming {
  readonly fetch: { readonly sqlite: number; readonly akb: number };
  /** Neighbours and trace together. For AKB, reading the graph out of the file is most of it. */
  readonly graph: { readonly sqlite: number; readonly akb: number };
  /** `akb` is the search without an index. */
  readonly find: { readonly sqlite: number; readonly akb: number; readonly indexed: number };
}

/**
 * What a comparison found.
 *
 * @task T16245
 */
export interface MemoryComparison {
  /**
   * Whether the proof holds, fetch, neighbours and trace match, a search answers
   * alike with the saved index, nothing is disclosed and nothing is unproven.
   */
  readonly ok: boolean;
  /** The proof of the whole file, also of the rows that no question asks for. */
  readonly proof: MemoryProofReport;
  /** What was not asked, or compared no row. */
  readonly unproven: readonly string[];
  /** Entries of the file that the plan does not carry, such as a private row: by graph id, or by key. */
  readonly disclosed: readonly string[];
  /**
   * Replaced without an end date: CLEO shows it as current, the plan as replaced. By graph id,
   * and in no tally. AKB does with it what the plan says. No written rule settles which of the
   * two is right, so any fails the comparison.
   */
  readonly unended: readonly string[];
  /** Against the product's own fetch. */
  readonly fetch: MemoryAnswerTallies;
  /**
   * Against the rows of the plan, not the product's fetch: patterns and learnings
   * of the global store, which that does not read. Always empty for a project.
   */
  readonly fetchThroughPlan: MemoryAnswerTallies;
  readonly neighbours: MemoryAnswerTallies;
  readonly trace: MemoryAnswerTallies;
  readonly find: readonly MemoryFindComparison[];
  readonly index: MemoryIndexUse;
  readonly timing: MemoryCompareTiming;
}
