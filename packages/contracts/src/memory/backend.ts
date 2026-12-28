/**
 * What a second memory backend offers while CLEO's memory is piloted in AKB
 * (T16115). SQLite takes every write first, so there is no write method.
 *
 * A read is answered in full from one complete, current snapshot, or refused
 * with a reason. After a refusal SQLite answers the whole query and the host
 * records the reason. Nothing in between can be expressed.
 *
 * Types only (arch gate 10): no runtime values are exported from here.
 *
 * @task T16115
 * @epic T14723
 * @module memory/backend
 */

import type { MemoryGraphNode, MemoryGraphTraceNode } from '../operations/memory.js';
import type { FetchedBrainEntry } from './fetch.js';
import type { BrainCompactHit, SearchBrainCompactParams } from './search.js';

/**
 * The values of the `brain.backend` setting. SQLite when it is not set.
 *
 * @task T16115
 */
export type MemoryBackendName = 'sqlite' | 'akb';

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

/**
 * What to search for. It has no peer filter: peer queries stay with SQLite, so
 * the host must not pass one on without its filter.
 *
 * @task T16115
 */
export type MemoryQuery = Readonly<
  Pick<SearchBrainCompactParams, 'query' | 'limit' | 'tables' | 'includeHistory'>
>;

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
 * Why a backend did not answer.
 *
 * - `no-snapshot` — nothing complete has been carried for this scope yet.
 * - `stale` — SQLite has changed since the carry, or that cannot be ruled out.
 * - `not-carried` — the answer could depend on rows that stay in SQLite, such
 *   as held rows or learned edges.
 * - `caller` — what this caller may read cannot be established.
 * - `truncated` — the backend cut the result short of what was asked for.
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
 * An empty `rows` says that nothing matches, not that something is uncertain.
 *
 * @task T16115
 */
export type MemoryAnswer<Row> =
  | { readonly answered: true; readonly snapshot: MemorySnapshot; readonly rows: readonly Row[] }
  | { readonly answered: false; readonly reason: MemoryRefusalReason };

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
  /** Entries by id. An id without a row is not there for this caller. */
  fetch(
    scope: MemoryStoreScope,
    ids: readonly string[],
    caller: MemoryCaller,
  ): Promise<MemoryAnswer<FetchedBrainEntry>>;
  /** Entries that match a query, best first. */
  find(
    scope: MemoryStoreScope,
    query: MemoryQuery,
    caller: MemoryCaller,
  ): Promise<MemoryAnswer<BrainCompactHit>>;
  /** Nodes that a node points to, over one edge type or, with `null`, over all. */
  neighbors(
    scope: MemoryStoreScope,
    nodeId: string,
    edgeType: string | null,
    caller: MemoryCaller,
  ): Promise<MemoryAnswer<MemoryGraphNode>>;
  /** Nodes reachable from a node, itself included, up to a depth. */
  trace(
    scope: MemoryStoreScope,
    nodeId: string,
    maxDepth: number,
    caller: MemoryCaller,
  ): Promise<MemoryAnswer<MemoryGraphTraceNode>>;
  /** Copy what changed in SQLite since the last carry. */
  carry(scope: MemoryStoreScope): Promise<MemoryCarryReport>;
  /** Compare every carried row with SQLite. */
  prove(scope: MemoryStoreScope): Promise<MemoryProofReport>;
  /** Write the carried rows into the empty database at `emptyDbPath`. */
  restore(scope: MemoryStoreScope, emptyDbPath: string): Promise<MemoryRestoreReport>;
  /** Release the backend's files. */
  close(): Promise<void>;
}
