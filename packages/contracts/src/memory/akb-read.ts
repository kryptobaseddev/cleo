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
 * Why a checked reader gave no answer. For the host's own figures: a caller who is
 * told more than the one refusal learns what it may not.
 *
 * @task T16557
 */
export type MemoryRefusalReason =
  /** The pilot is off, its engine did not load, or the store may be a real one. */
  | 'not allowed here'
  /** Gone, replaced, not an AKB store, or with a log beside it. */
  | 'unusable file'
  /** The file names no origin, or that of another store or device. */
  | 'file from elsewhere'
  /** The file was made by another engine than the pinned one, or does not name its engine. */
  | 'file of another engine'
  /** Gone, replaced, unreadable, or under a restore. */
  | 'unusable store'
  /** The project record beside the store is missing, damaged or of another project. */
  | 'store of another project'
  /** The file, or the CLEO home beside the store, does not say which global store it is. */
  | 'store not named'
  /** The file is of the global store of another CLEO home or machine. */
  | 'store of another home'
  /** The store has changed since the export, or other rules made the file. */
  | 'not current'
  /** The store changed again during every digest. */
  | 'store never rests'
  /** The host knows no such caller, failed, or changed its answer during the read. */
  | 'caller not known'
  /** The caller asked for a past that it may not have. */
  | 'history not open'
  | 'reader closed'
  /** The engine failed while it read. */
  | 'read failed';

/**
 * How often each reason was met. The host makes one, empty, and the reader adds to it:
 * one for every opening and every call that gets no answer, whatever the store does.
 *
 * @task T16557
 */
export type MemoryRefusalCounts = Partial<Record<MemoryRefusalReason, number>>;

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
