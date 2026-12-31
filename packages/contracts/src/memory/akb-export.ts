/**
 * What the AKB memory pilot's export passes between its parts and reports (T16181).
 *
 * Types only (arch gate 10): no runtime values are exported from here.
 *
 * @task T16181
 * @epic T14723
 * @module memory/akb-export
 */

import type { TableScope } from '../table-classification.js';
import type { MemoryProofReport, MemoryRowFinding } from './backend.js';
import type { MemoryLeftOut } from './table-plan.js';

/**
 * One cell as SQLite stores it. Text is bytes, so no decoding can hide a change.
 *
 * @task T16181
 */
export interface MemoryCell {
  readonly column: string;
  /** What SQLite's `typeof` says. */
  readonly type: string;
  readonly value: string | number | bigint | Uint8Array | null;
}

/**
 * One source row with every carried cell.
 *
 * @task T16181
 */
export interface MemoryCarriedRow {
  /** The physical name. */
  readonly table: string;
  readonly cells: readonly MemoryCell[];
}

/**
 * Who may read an entry: collaborators, the owner's own agents, or only the
 * export and its proof.
 *
 * @task T16181
 */
export type MemoryAudience = 'internal' | 'personal' | 'restricted';

/**
 * How a row stands, such as `{ proposed: true }`: exactly one name. AKB searches the values of
 * an entry and not the names in it, so no search finds a memory by its status. Read it with
 * `standingOf` in core (`memory/pilot/akb-plan.ts`), here and in what AKB answers.
 * A workaround, until AKB has a field option that leaves a field out of the search.
 *
 * @task T16322
 */
export type MemoryStanding = Readonly<Record<string, true>>;

/**
 * How one source row stands in the AKB file.
 *
 * @task T16181
 */
export interface MemoryAkbEntry {
  readonly row: MemoryCarriedRow;
  /** Primary key values of the row, in key order. */
  readonly id: readonly string[];
  /** The entry's key. It says nothing about the row. */
  readonly key: string;
  readonly kind: string;
  readonly title: string;
  readonly audience: MemoryAudience;
  /** When it began to apply. */
  readonly from: string;
  /** When it stopped, or `null`. */
  readonly to: string | null;
  /** Key of the entry that replaced it. */
  readonly successor?: string;
  readonly data: Readonly<Record<string, string | readonly string[] | MemoryStanding>>;
}

/**
 * A row the plan carries and the export does not.
 *
 * @task T16181
 */
export interface MemoryHeldRow extends MemoryRowFinding {
  readonly row: MemoryCarriedRow;
}

/**
 * What becomes of each row the table plan carries: an entry, or a reason.
 *
 * @task T16181
 */
export interface MemoryAkbPlan {
  /** Rows that say something first, then the ties between them. */
  readonly entries: readonly MemoryAkbEntry[];
  readonly held: readonly MemoryHeldRow[];
}

/**
 * Where the rows of one table went. `rows` is `carried` plus everything in `stays`.
 *
 * @task T16181
 */
export interface MemoryTableAccount {
  /** The physical name. */
  readonly table: string;
  readonly rows: number;
  /** Rows found in the AKB file. */
  readonly carried: number;
  /** Rows that are in SQLite only, counted by reason. */
  readonly stays: Readonly<Record<string, number>>;
}

/**
 * Where an AKB memory file comes from. Every change in the file names it.
 *
 * @task T16246
 */
export interface MemoryExportOrigin {
  /** The AKB space of the store: the hashed project, or the global one. */
  readonly scope: string;
  /** The label of the device that the caller gave. An assertion, never a permission. */
  readonly device: string;
  /**
   * One digest over every memory and document table of the source, carried or not. It alone
   * says whether the file is a complete copy of what the plan carries from that source.
   */
  readonly source: string;
  /**
   * The same without the logs of everyday work, which no answer depends on. It says only
   * whether the file may still answer. `null` in a file from before there was one, which
   * then gives no answer.
   */
  readonly answers: string | null;
  /** The mark of the rules that made entries of the rows, or `null` in a file from before there was one. */
  readonly rules: string | null;
  /**
   * The SHA-256 of the engine file that made it, or `null` in a file from before engines were
   * named. Another engine may make other entries, keys or words of the same rows.
   */
  readonly engine: string | null;
  /**
   * Which global store it was: a hash, from `globalStoreId`, that another CLEO home or machine
   * does not give. `null` for a project, whose `scope` says it, and when nobody could say.
   */
  readonly store: string | null;
  /** The `source` of the export that was in place when this one began, or `null`. */
  readonly replaces: string | null;
}

/**
 * How an AKB memory file stands to a source. `not current` does not say older:
 * nothing in the file can prove that.
 *
 * @task T16246
 */
export type MemoryFileState = 'current' | 'direct predecessor' | 'not current';

/**
 * Why an export was refused or failed. The file that was there before is then as it was.
 *
 * @task T16557
 */
export type MemoryExportRefusalReason =
  /**
   * The pilot is off, its engine did not load, the store may be a real one, or the name is
   * free and no new file can be made at that place.
   */
  | 'not allowed here'
  | 'device label not opaque'
  /**
   * Something is at the name, and the engine did not open it: it is no AKB store, is in use,
   * or lies where the pilot opens none, which is not looked at first when a file is there.
   */
  | 'earlier file not opened'
  /** The file at the name does not name one origin, or that of another store or device. */
  | 'earlier file from elsewhere'
  /** The store holds no row to carry. */
  | 'nothing to carry'
  /** AKB refused an entry, or left one waiting for a review. */
  | 'entry not published'
  /** The new file does not match its source. */
  | 'proof failed'
  /** Another writer changed what is at the name while the export ran. */
  | 'earlier file changed'
  /** Anything else, such as a store that cannot be read. */
  | 'export failed';

/**
 * How often each reason was met. The host makes one, empty, and the export adds to it: one
 * for every export that puts no file in place, also when the earlier file is still current.
 *
 * @task T16557
 */
export type MemoryExportRefusalCounts = Partial<Record<MemoryExportRefusalReason, number>>;

/**
 * What one finished export did.
 *
 * @task T16181
 */
export interface MemoryAkbReport {
  readonly scope: TableScope;
  /** Every memory and document table that is not derived. */
  readonly tables: readonly MemoryTableAccount[];
  /** Derived tables and columns, and search indexes, each with its reason. */
  readonly leftOut: readonly MemoryLeftOut[];
  /** Rows of carried tables that were held back. */
  readonly held: readonly MemoryRowFinding[];
  /**
   * Documents and versions without a stored file that fits their digest: it is missing or
   * damaged. Their rows are in the AKB file, which never holds the bytes of a document.
   */
  readonly damaged: readonly MemoryRowFinding[];
  readonly proof: MemoryProofReport;
  readonly origin: MemoryExportOrigin;
  /**
   * Whether a search index was saved beside the file. Whether a search uses it, only that
   * search says (`onIndex`).
   */
  readonly indexed: boolean;
  /** Whether the folder was flushed too. If not, a power cut may bring the earlier file back. */
  readonly durable: boolean;
}
