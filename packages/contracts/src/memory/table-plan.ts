/**
 * Where each memory and document table lives while CLEO's memory is piloted in
 * AKB (T16114). The plan itself lives in core (`memory/pilot/table-plan.ts`).
 *
 * Types only (arch gate 10): no runtime values are exported from here.
 *
 * @task T16114
 * @epic T14723
 * @module memory/table-plan
 */

import type { TableScope } from '../table-classification.js';

/**
 * How a date column stores its moment.
 *
 * - `utc-text` — UTC text, with or without a zone (`datetime('now')` writes none).
 * - `utc-ms` — an INTEGER count of milliseconds since the Unix epoch.
 * - `not-utc` — not reliably UTC: a calendar date, a caller's own text, or a mix
 *   of those with real instants. Never read it as an instant.
 *
 * @task T16114
 */
export type MemoryDateForm = 'utc-text' | 'utc-ms' | 'not-utc';

/**
 * The exported function that rebuilds derived rows.
 *
 * @task T16114
 */
export interface MemoryRebuild {
  /** Its module under `packages/core/src`, without the extension. */
  readonly module: string;
  /** The exported name. */
  readonly fn: string;
  /** What must run first, or what the caller must pass, when it is not enough alone. */
  readonly needs?: string;
}

/**
 * Rows of a carried table that stay in SQLite all the same.
 *
 * @task T16114
 */
export interface MemoryRowsThatStay {
  /** Why these rows stay. */
  readonly reason: string;
  /** What rebuilds these rows, when they are derived. */
  readonly rebuild?: MemoryRebuild;
  /** Column to values: a row stays when any named column holds a listed value. */
  readonly where: Readonly<Record<string, readonly string[]>>;
}

/**
 * Where a table lives during the pilot. SQLite takes every write first in all
 * three cases.
 *
 * - `carried` — its rows are copied into AKB, except `rowsThatStay`.
 * - `sqlite` — it stays in SQLite only, for `reason`.
 * - `derived` — it is not copied; `rebuild` makes it again from other rows.
 *
 * @task T16114
 */
export type MemoryTableHome =
  | { readonly home: 'carried'; readonly rowsThatStay?: MemoryRowsThatStay }
  | { readonly home: 'sqlite'; readonly reason: string }
  | { readonly home: 'derived'; readonly rebuild: MemoryRebuild };

/**
 * The pilot's plan for one physical table.
 *
 * @task T16114
 */
export type MemoryTablePlan = MemoryTableHome & {
  /**
   * Every date column of the table and how it stores its moment; `null` for a
   * table of another domain, whose dates the pilot never reads.
   */
  readonly dates: Readonly<Record<string, MemoryDateForm>> | null;
};

/**
 * How many rows, and a SHA-256 over their exact cells. The digest does not
 * depend on the order of rows or columns, nor on the machine.
 *
 * @task T16117
 */
export interface MemoryRowSet {
  /** The number of rows. */
  readonly rows: number;
  /** Lowercase hex. */
  readonly digest: string;
}

/**
 * One table of a {@link MemoryExportReport}: all its rows, whether or not they are carried.
 *
 * @task T16117
 */
export interface MemoryTableDigest extends MemoryRowSet {
  /** The physical name. */
  readonly table: string;
  /** The rows the plan copies into AKB; `null` for a table that stays in SQLite. */
  readonly carried: MemoryRowSet | null;
}

/**
 * Something in the store that no digest covers.
 *
 * @task T16117
 */
export interface MemoryLeftOut {
  /** The physical name of the table. */
  readonly table: string;
  /** The one column left out; absent when the whole table is. */
  readonly column?: string;
  /** Why. */
  readonly reason: string;
}

/**
 * What one read-only export found in one store, all from the same moment.
 *
 * @task T16117
 */
export interface MemoryExportReport {
  /** Which `cleo.db` was read. */
  readonly scope: TableScope;
  /** Every memory and document table that is not derived, by name. */
  readonly tables: readonly MemoryTableDigest[];
  /**
   * Everything else that belongs to memory or documents, derived tables the
   * store does not have, and tables with neither a plan nor a row.
   */
  readonly leftOut: readonly MemoryLeftOut[];
}
