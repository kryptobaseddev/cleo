/**
 * The part of the vendored AKB engine that CLEO's memory pilot calls (T16148).
 * The loader in core (`memory/pilot/akb-engine.ts`) is the only way to get one.
 *
 * Written by hand and checked by reading against the declarations of
 * `@cleocode/akb-core` 0.13.0. That package is not a dependency, because pinning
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
  readonly pinned?: boolean;
  readonly valid?: AkbPeriod;
  readonly override?: boolean;
  readonly data: Readonly<Record<string, unknown>>;
  /** Keys of entries that read alike but are about something else. */
  readonly distinct_from?: string[];
}

/** One change. `base` is the revision it was written for. */
export type AkbOp =
  | (AkbNewEntry & { readonly op: 'create' })
  | (AkbNewEntry & {
      readonly op: 'supersede';
      readonly replaces: { space?: string; key: string; base: number }[];
    })
  | {
      readonly op: 'update';
      readonly space?: string;
      readonly key: string;
      readonly base: number;
      readonly valid?: AkbPeriod;
      readonly override?: boolean;
      readonly correct?: boolean;
      readonly distinct_from?: string[];
      readonly set: Partial<Pick<AkbNewEntry, 'title' | 'audience' | 'tags' | 'pinned' | 'data'>>;
    }
  | {
      readonly op: 'retire';
      readonly space?: string;
      readonly key: string;
      readonly base: number;
      readonly from?: string;
    }
  | { readonly op: 'verify'; readonly space?: string; readonly key: string; readonly base: number };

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
  readonly citations: string[];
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
}

/** A saved search index. Private: keep the digest in trusted storage, apart from the content. */
export interface AkbSearchIndex {
  readonly digest: string;
  readonly content: string;
}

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

/** An open store. Keep it with the engine that opened it, and close it. */
export interface AkbStore {
  submit(actor: AkbActor, submission: AkbSubmission): Promise<AkbSubmitResult>;
  /** `null` for an entry that is missing and for one this caller may not read. */
  get(
    actor: AkbActor,
    key: string,
    opts?: { spaces?: string[]; at?: string; known?: number | string; kind?: string },
  ): Promise<AkbEntry | null>;
  /** `null` when the caller's spaces cannot be indexed. */
  searchIndex(actor: AkbActor): Promise<AkbSearchIndex | null>;
  /** An index that no longer fits is ignored without a word, and the whole store is loaded. */
  search(
    actor: AkbActor,
    query: string,
    opts?: { index?: AkbSearchIndex | null; spaceFirst?: boolean; limit?: number },
  ): Promise<AkbSearchHit[]>;
  /** Recomputes every hash. An empty list means the history is intact. */
  verifyIntegrity(): Promise<string[]>;
  /** A complete copy with its history. */
  dump(): Promise<{
    akb_dump: 1;
    tables: Record<string, Record<string, string | number | null>[]>;
  }>;
  close(): Promise<void>;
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

/** A database connection, passed to `Akb.open` and closed with the store. */
export interface AkbDriver {
  readonly dialect: 'sqlite' | 'postgres';
  close(): Promise<void>;
}

/** The engine module. */
export interface AkbEngine {
  readonly Akb: {
    open(
      driver: AkbDriver,
      opts?: {
        /** Kinds of its own, as plain data with JSON Schema fields. */
        schema?: Readonly<Record<string, unknown>>;
        migrate?: boolean;
        clock?: () => Date;
      },
    ): Promise<AkbStore>;
  };
  /**
   * Opens a file of AKB's own through Node's SQLite, creating it unless `readOnly`.
   * Never pass a CLEO database: AKB would add its tables and set its own pragmas.
   */
  sqlite(path: string, opts?: { readOnly?: boolean }): AkbDriver;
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
