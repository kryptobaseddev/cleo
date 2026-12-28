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

/**
 * How a date column stores its moment.
 *
 * - `utc-text` — UTC text, with or without a zone (`datetime('now')` writes none).
 * - `utc-ms` — an INTEGER count of milliseconds since the Unix epoch.
 * - `not-utc` — a calendar date or hand-written text; never read it as an instant.
 *
 * @task T16114
 */
export type MemoryDateForm = 'utc-text' | 'utc-ms' | 'not-utc';

/**
 * Rows of a carried table that stay in SQLite all the same.
 *
 * @task T16114
 */
export interface MemoryRowsThatStay {
  /** Why these rows stay. */
  readonly reason: string;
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
  | {
      readonly home: 'derived';
      /** The exported function that rebuilds it, and its module under `packages/core/src`. */
      readonly rebuild: { readonly module: string; readonly fn: string };
    };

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
