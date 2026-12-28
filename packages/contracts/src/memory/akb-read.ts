/**
 * What the memory pilot's checked reader is told and answers (T16300).
 *
 * Types only (arch gate 10): no runtime values are exported from here.
 *
 * @task T16300
 * @epic T14723
 * @module memory/akb-read
 */

import type { AkbEntry, AkbSearchHit } from './akb-engine.js';
import type { MemoryAudience } from './akb-export.js';

/**
 * What the host lets the caller read now. It is asked anew at every check, so an
 * access that was taken away counts from the next one on.
 *
 * @task T16300
 */
export interface MemoryCaller {
  readonly audience: Exclude<MemoryAudience, 'restricted'>;
  /** Whether this caller may ask what an entry said in the past. */
  readonly history: boolean;
}

/**
 * A tie between two entries that the caller may both read now, by their keys.
 *
 * @task T16300
 */
export interface MemoryLink {
  readonly edge: string;
  readonly from: string;
  readonly to: string;
}

/**
 * An export that answers only while it is current. Every call checks before and
 * after it reads, and rejects with one refusal that names no entry. An entry that is
 * missing and one that the caller may not read give the same empty answer.
 *
 * @task T16300
 */
export interface CurrentMemoryExport {
  /**
   * What an entry says now, or its successor. With `asOf`, a past moment, what it said
   * then: only for a caller who may ask for history, else a refusal of its own.
   */
  get(key: string, asOf?: string): Promise<AkbEntry | null>;
  /** The best matches, each with a snippet. There is no further page: ask for more at once. */
  search(words: string, limit?: number): Promise<readonly AkbSearchHit[]>;
  /** The ties of an entry, one step both ways. */
  links(key: string): Promise<readonly MemoryLink[]>;
  /** The entries within three steps, the nearest first. */
  trace(key: string): Promise<ReadonlyArray<{ readonly key: string; readonly depth: number }>>;
  close(): Promise<void>;
}
