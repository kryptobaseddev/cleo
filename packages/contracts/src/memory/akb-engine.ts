/**
 * The part of the vendored AKB engine that CLEO's memory pilot calls (T16148).
 * The loader in core (`memory/pilot/akb-engine.ts`) is the only way to get one.
 * An explicit export is the only writer; everything else opens a store read-only.
 *
 * Written by hand and checked by reading against the declarations of
 * `@cleocode/akb-core` 0.15.2 and 0.16.0. That package is not a dependency, because pinning
 * it re-resolved unrelated Zod peers. Check this file again when the pin moves.
 * What an entry holds stays `unknown`: check it where it arrives.
 *
 * Types only (arch gate 10): no runtime values are exported from here.
 *
 * @task T16148
 * @epic T14723
 * @module memory/akb-engine
 */

/** Who is calling. The host builds it, never from what an agent passed. */
export interface AkbActor {
  readonly id: string;
  readonly kind: 'human' | 'agent' | 'system';
  readonly roles?: string[];
  /** The highest audience this caller may read. */
  readonly audience: string;
  /** The spaces this caller may use, most specific first. */
  readonly spaces?: string[];
}

/** Where a change comes from. */
export interface AkbEvidence {
  readonly type: 'document' | 'human' | 'system' | 'conversation' | 'web' | 'entry';
  readonly ref: string;
  readonly quote?: string;
}

/** When an entry applies. */
export interface AkbPeriod {
  readonly from?: string;
  readonly to?: string;
}

/** The fields of a new entry. The engine checks `data` against the schema of its kind. */
export interface AkbNewEntry {
  readonly space?: string;
  readonly key: string;
  readonly kind: string;
  readonly title: string;
  readonly audience?: string;
  readonly tags?: string[];
  readonly valid?: AkbPeriod;
  readonly data: Readonly<Record<string, unknown>>;
  /** Keys of entries that read alike but are about something else. */
  readonly distinct_from?: string[];
}

/**
 * One change. `base` is the revision it was written for. The pilot needs no
 * update with dates, and one can undo an end date that was set meanwhile. AKB's
 * guard against that, `read`, is left out here with the dates. Without it, any
 * update can bring back an entry that was ended meanwhile (AKB T062).
 */
export type AkbOp =
  | (AkbNewEntry & { readonly op: 'create' })
  | (AkbNewEntry & {
      readonly op: 'supersede';
      readonly replaces: { readonly space?: string; readonly key: string; readonly base: number }[];
    })
  | {
      readonly op: 'update';
      readonly space?: string;
      readonly key: string;
      readonly base: number;
      readonly distinct_from?: string[];
      readonly set: Partial<Pick<AkbNewEntry, 'title' | 'audience' | 'tags' | 'data'>>;
    }
  | {
      readonly op: 'retire';
      readonly space?: string;
      readonly key: string;
      readonly base: number;
      readonly from?: string;
    };

/** Changes that are published together or not at all. */
export interface AkbSubmission {
  readonly ops: AkbOp[];
  readonly reason: string;
  readonly evidence?: AkbEvidence[];
  readonly run?: string;
  readonly idempotency_key?: string;
}

/** What became of a submission. */
export interface AkbSubmitResult {
  readonly id: string;
  /** `published` or `pending`, unless this repeats an earlier submission. */
  readonly status: 'pending' | 'published' | 'rejected' | 'stale' | 'withdrawn';
  readonly seq: number | null;
  readonly reviews_needed: number;
  readonly review_by: string[];
  readonly citations: string[];
  /** Sent before under the same idempotency key. Nothing was done now. */
  readonly repeated?: true;
  readonly may_compete?: { wrote: string; existing: string; title: string; score: number }[];
}

/** An entry as one caller reads it. */
export interface AkbEntry {
  readonly citation: string;
  readonly space: string;
  readonly key: string;
  readonly kind: string;
  readonly rev: number;
  readonly title: string;
  readonly audience: string;
  readonly tags: string[];
  readonly pinned: boolean;
  readonly data: Readonly<Record<string, unknown>>;
  readonly valid: { from: string | null; to: string | null };
  readonly override: boolean;
  readonly trust: 'human' | 'machine';
  readonly stale: boolean;
  readonly verified_at: string;
  /** Set when the requested key was replaced and this is its successor. */
  readonly redirected_from?: string;
  /** This entry and every fact embedded in it. */
  readonly citations: string[];
  /** An embedded fact is gone or not for this reader. The text says [unavailable] there. */
  readonly unresolved?: true;
  /** Why to look twice before relying on it, in a few words each. */
  readonly marks?: string[];
  /** Problems reported since it was last written or confirmed. */
  readonly flagged?: string[];
  /** What it rests on that changed after it was last confirmed. */
  readonly basis_changed?: string[];
  /** Something it rests on is gone or not for this reader. */
  readonly basis_missing?: true;
}

/** One search result. */
export interface AkbSearchHit {
  readonly citation: string;
  readonly space: string;
  readonly key: string;
  readonly kind: string;
  readonly title: string;
  readonly snippet: string;
  readonly trust: string;
  readonly stale: boolean;
  readonly score: number;
  /** As on an entry. */
  readonly marks?: string[];
}

/** A saved search index. Private: keep the digest in trusted storage, apart from the content. */
export interface AkbSearchIndex {
  readonly digest: string;
  readonly content: string;
}

/** How the index served one search. `rejected` is one that does not fit; `bypassed` also when none was given. */
export type AkbIndexStatus = 'used' | 'bypassed' | 'rejected';

/** A source record to import. List predecessors first and name them by their source id. */
export interface AkbImportRecord {
  readonly id: string;
  readonly date: string;
  readonly entry: AkbNewEntry;
  /** At least one. */
  readonly sources: AkbEvidence[];
  readonly replaces?: string[];
}

/** What an import did, in input order. `results` is `null` for a preview. */
export interface AkbImportReceipt {
  readonly digest: string;
  readonly run: string;
  readonly results: (AkbSubmitResult & { undone?: true })[] | null;
}

/** One stored row, as SQLite gives it. */
export type AkbRow = Record<string, string | number | null>;

/** The tables of a store, as they stand at one moment. */
export interface AkbTables {
  /** Every AKB table that the file has, but `akb_meta` and `akb_identity`. */
  names(): Promise<string[]>;
  /** Every row of one table by rowid, read a few at a time. */
  rows(name: string): AsyncIterable<AkbRow>;
}

/**
 * A store opened read-only. Close it. It answers with what the file holds, however old:
 * nothing here asks CLEO's store. For an answer use `openCurrentMemoryExport`.
 */
export interface AkbReader {
  /** `null` for an entry that is missing and for one this caller may not read. */
  get(
    actor: AkbActor,
    key: string,
    /** `known` is the last change to go by, as `seq` of a checkpoint. AKB then reads this entry only, and not the whole store. */
    opts?: { spaces?: string[]; at?: string; known?: number },
  ): Promise<AkbEntry | null>;
  /**
   * An index that no longer fits, or that another version of AKB made, is ignored, and the whole store is loaded. `onIndex` is
   * called once after a search that succeeds, and what it throws is ignored. For the host alone.
   */
  search(
    actor: AkbActor,
    query: string,
    opts?: { index?: AkbSearchIndex | null; spaceFirst?: boolean; limit?: number },
    onIndex?: (status: AkbIndexStatus) => void,
  ): Promise<AkbSearchHit[]>;
  /** The last change; `null` when there is none. */
  checkpoint(): Promise<{ seq: number; hash: string; at: string } | null>;
  /** Recomputes every hash. An empty list means the history is intact. */
  verifyIntegrity(): Promise<string[]>;
  /** Read what is stored, also what no caller is shown. Calling the reader inside `use` never returns. */
  readTables<T>(use: (tables: AkbTables) => Promise<T>): Promise<T>;
  /** Whether the path still leads to the file that was opened, and nobody has written to it. */
  unchanged(): boolean;
  close(): Promise<void>;
}

/** A store opened for the export that fills it. */
export interface AkbStore extends Omit<AkbReader, 'readTables' | 'unchanged'> {
  submit(actor: AkbActor, submission: AkbSubmission): Promise<AkbSubmitResult>;
  /** `null` when the caller's spaces cannot be indexed. */
  searchIndex(actor: AkbActor): Promise<AkbSearchIndex | null>;
}

/** What an AKB error says about its cause. */
export type AkbErrorCode =
  | 'INVALID'
  | 'INVALID_TIME'
  | 'INVALID_SCHEMA'
  | 'NOT_FOUND'
  | 'EXISTS'
  | 'DUPLICATE'
  | 'STALE_BASE'
  | 'EVIDENCE_REQUIRED'
  | 'DENIED'
  | 'BROKEN_REFERENCE'
  | 'AUDIENCE_LEAK'
  | 'MANAGED'
  | 'SUPERSEDED'
  | 'NOT_PENDING'
  | 'UNDO_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'SCHEMA_DRIFT'
  | 'BAD_DIGEST'
  | 'VERSIONED_NAME'
  | 'COMPETING'
  | 'CONFLICT'
  | 'STORE_FORMAT'
  | 'BUSY'
  | 'PINNED_OVERFLOW';

/** An error thrown by the engine. */
export interface AkbEngineError extends Error {
  readonly code: AkbErrorCode;
  readonly detail?: unknown;
}

/** How the export opens a store. */
export interface AkbExportOptions {
  /** Kinds of its own, as plain data with JSON Schema fields. */
  readonly schema?: Readonly<Record<string, unknown>>;
}

/** What the loader hands out. The engine's own way to open any file is not part of it. */
export interface AkbPilotEngine {
  /**
   * Opens a finished store in the pilot's own folder, read-only and leaving no
   * file behind. Open it again to see what a later export wrote.
   */
  openStore(path: string): Promise<AkbReader>;
  /** For the synthetic export alone: opens a store there to write it, and makes a missing one. */
  openForExport(path: string, opts?: AkbExportOptions): Promise<AkbStore>;
  /** Previews a batch. Pass the digest of the preview as `apply` to file it. */
  importRecords(
    store: AkbStore,
    actor: AkbActor,
    batch: string,
    records: AkbImportRecord[],
    opts?: { apply?: string },
  ): Promise<AkbImportReceipt>;
  readonly AkbError: new (code: AkbErrorCode, message: string) => AkbEngineError;
}
