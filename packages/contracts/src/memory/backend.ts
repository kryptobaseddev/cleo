/**
 * What a second memory backend offers while CLEO's memory is piloted in AKB
 * (T16115). SQLite takes every write first, so there is no write method.
 *
 * A read is answered in full from one complete, current snapshot, or refused
 * with a reason. After a refusal SQLite answers the whole query and the host
 * records the reason. Nothing in between can be expressed.
 *
 * Types and const data only (arch gate 10).
 *
 * @task T16115
 * @epic T14723
 * @module memory/backend
 */

import type { MemoryGraphNode, MemoryGraphTraceNode } from '../operations/memory.js';
import type { FetchedBrainEntry } from './fetch.js';
import type { BrainCompactHit, SearchBrainCompactParams } from './search.js';

/**
 * The values of the `brain.backend` setting. SQLite when it is not set. The
 * reader and `cleo config set` both take them from here (T16341).
 *
 * @task T16115
 */
export const MEMORY_BACKEND_NAMES = ['sqlite', 'akb'] as const;

/** One of {@link MEMORY_BACKEND_NAMES}. */
export type MemoryBackendName = (typeof MEMORY_BACKEND_NAMES)[number];

/**
 * The `brain.backend` setting as read from the config files.
 *
 * @task T16115
 */
export interface MemoryBackendSetting {
  /** The backend to use: `sqlite` whenever `problem` is present. */
  readonly backend: MemoryBackendName;
  /** Why the configured value was not used, for the caller to report. */
  readonly problem?: string;
}

/**
 * The one store a call is about. Unlike `MemoryScope`, it names the project.
 *
 * @task T16115
 */
export type MemoryStoreScope =
  | { readonly scope: 'project'; readonly projectId: string }
  | { readonly scope: 'global' };

/**
 * Who is asking. The host fills it from the bound session and never from what
 * an agent passed, so it is a parameter of its own and part of no query.
 *
 * @task T16115
 */
export interface MemoryCaller {
  /** The bound session, or `null` when there is none. */
  readonly sessionId: string | null;
  /** The bound agent, or `null` when there is none. */
  readonly agentId: string | null;
}

/** The search parameters a second backend understands. */
type MemoryQueryField = 'query' | 'limit' | 'tables' | 'includeHistory';

/**
 * What to search for. Every other search parameter, such as the peer filter, is
 * forbidden rather than left out, so none can be dropped unnoticed, and neither
 * can one that is added later. A search that needs one stays with SQLite.
 *
 * @task T16115
 */
export type MemoryQuery = Readonly<Pick<SearchBrainCompactParams, MemoryQueryField>> & {
  readonly [Field in Exclude<keyof SearchBrainCompactParams, MemoryQueryField>]?: never;
};

/**
 * The state of both stores that an answer was read from.
 *
 * @task T16115
 */
export interface MemorySnapshot {
  /** Marks the SQLite state that was carried. Opaque: compare for equality only. */
  readonly source: string;
  /** Marks the AKB state that was read. Opaque: compare for equality only. */
  readonly copy: string;
}

/**
 * Why a backend did not answer. It is for the host alone, which records it and
 * must not pass it on to the agent: it could tell a caller that a row hidden
 * from it exists.
 *
 * - `no-snapshot` — nothing complete has been carried for this scope yet.
 * - `stale` — SQLite has changed since the carry, or that cannot be ruled out.
 * - `not-carried` — the answer could depend on rows that stay in SQLite, such
 *   as held rows, rows of a peer or learned edges, or on a row that is closed
 *   in AKB only.
 * - `caller` — what this caller may read at all cannot be established.
 * - `truncated` — the backend itself could not see every match, so neither the
 *   order nor the total is certain. Reaching the caller's own `limit` is not
 *   this: it is a full answer, whose `total` says how many matched.
 * - `failed` — the backend could not be opened or read.
 *
 * @task T16115
 */
export type MemoryRefusalReason =
  | 'no-snapshot'
  | 'stale'
  | 'not-carried'
  | 'caller'
  | 'truncated'
  | 'failed';

/**
 * A full answer with the snapshot it came from, or a refusal with its reason.
 * An empty result says that nothing matches, not that something is uncertain.
 *
 * @task T16115
 */
export type MemoryAnswer<Result> =
  | { readonly answered: true; readonly snapshot: MemorySnapshot; readonly result: Result }
  | { readonly answered: false; readonly reason: MemoryRefusalReason };

/**
 * The result of a fetch. Every id asked for has a row or is in `notFound`.
 *
 * @task T16115
 */
export interface MemoryFetched {
  /** The entries found. Two tables may each hold an entry with the same id. */
  readonly rows: readonly FetchedBrainEntry[];
  /**
   * Ids that neither the source nor this caller has. One that does not exist
   * and one the caller may not read are both listed here, with nothing to tell
   * them apart. An id that the backend knows to stay in SQLite, or to be closed
   * in AKB only, is never listed: it makes the whole answer a `not-carried`
   * refusal, so that SQLite answers.
   */
  readonly notFound: readonly string[];
}

/**
 * The result of a search.
 *
 * @task T16115
 */
export interface MemoryFound {
  /**
   * The best matches first, at most the query's `limit` over all tables together.
   * An omitted `limit` means 10, as in `searchBrainCompact`.
   */
  readonly hits: readonly BrainCompactHit[];
  /** All matches this caller may read, before `limit` was applied. */
  readonly total: number;
}

/**
 * One source row and what is to be said about it.
 *
 * @task T16115
 */
export interface MemoryRowFinding {
  /** Physical table name. */
  readonly table: string;
  /** Primary key values, in key order. */
  readonly key: readonly string[];
  /** What was found. Never quotes the row's content. */
  readonly reason: string;
}

/**
 * What one carry from SQLite did.
 *
 * @task T16115
 */
export interface MemoryCarryReport {
  /** Rows carried for the first time. */
  readonly made: number;
  /** Rows carried again because they changed. */
  readonly changed: number;
  /** Rows that stay in SQLite by rule. */
  readonly held: readonly MemoryRowFinding[];
  /** Rows the backend did not accept. */
  readonly refused: readonly MemoryRowFinding[];
  /** Rows changed in the backend since the last carry, and left alone. */
  readonly conflicts: readonly MemoryRowFinding[];
}

/**
 * One table in a proof.
 *
 * @task T16115
 */
export interface MemoryTableProof {
  /** Rows in SQLite. */
  readonly rows: number;
  /** Rows of those that were held, of which nothing is proven. */
  readonly held: number;
  /** Rows read back from the backend. */
  readonly copied: number;
  /** Digest of the SQLite rows that should have been carried. */
  readonly sourceDigest: string;
  /** Digest of the rows the backend holds. Equal to `sourceDigest` when proven. */
  readonly copyDigest: string;
}

/**
 * The comparison of every carried row with its source.
 *
 * @task T16115
 */
export interface MemoryProofReport {
  /** True only when nothing is missing, changed or extra. */
  readonly ok: boolean;
  /** Each table by its physical name. */
  readonly tables: Readonly<Record<string, MemoryTableProof>>;
  /** Source rows the backend does not hold. */
  readonly missing: readonly MemoryRowFinding[];
  /** Rows that differ from their source. */
  readonly changed: readonly MemoryRowFinding[];
  /** Rows the backend holds without a source row. */
  readonly extra: readonly MemoryRowFinding[];
}

/**
 * What a restore into an empty database wrote. It covers carried rows only, as
 * of the last carry; the tables that stay need CLEO's own backup.
 *
 * @task T16115
 */
export interface MemoryRestoreReport {
  /** Rows written, by physical table name. */
  readonly written: Readonly<Record<string, number>>;
  /** Rows that were not written. */
  readonly left: readonly MemoryRowFinding[];
}

/**
 * A second memory backend beside SQLite.
 *
 * @task T16115
 */
export interface MemoryBackend {
  /** Entries by id, and the ids that have none. */
  read(
    scope: MemoryStoreScope,
    ids: readonly string[],
    caller: MemoryCaller,
  ): Promise<MemoryAnswer<MemoryFetched>>;
  /** Entries that match a query, and how many there are. */
  find(
    scope: MemoryStoreScope,
    query: MemoryQuery,
    caller: MemoryCaller,
  ): Promise<MemoryAnswer<MemoryFound>>;
  /** Nodes that a node points to, over one edge type or, with `null`, over all. */
  neighbors(
    scope: MemoryStoreScope,
    nodeId: string,
    edgeType: string | null,
    caller: MemoryCaller,
  ): Promise<MemoryAnswer<readonly MemoryGraphNode[]>>;
  /** Nodes reachable from a node, itself included, up to a depth. */
  trace(
    scope: MemoryStoreScope,
    nodeId: string,
    maxDepth: number,
    caller: MemoryCaller,
  ): Promise<MemoryAnswer<readonly MemoryGraphTraceNode[]>>;
  /** Copy what changed in SQLite since the last carry. */
  carry(scope: MemoryStoreScope): Promise<MemoryCarryReport>;
  /** Compare every carried row with SQLite. */
  prove(scope: MemoryStoreScope): Promise<MemoryProofReport>;
  /** Write the carried rows into the empty database at `emptyDbPath`. */
  restore(scope: MemoryStoreScope, emptyDbPath: string): Promise<MemoryRestoreReport>;
  /** Release the backend's files. */
  close(): Promise<void>;
}
