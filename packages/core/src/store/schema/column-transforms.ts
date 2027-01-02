/**
 * The values some TEXT columns are stored as (T13861). Kept free of Drizzle and
 * of the store, because the shared sync merge module needs it (T15187).
 *
 * @module store/schema/column-transforms
 * @task T13861
 */

import { redactJsonText } from '@cleocode/utils';

/** A transform applied to a TEXT column's value before it is stored. */
export type ColumnTransform = (value: string) => string;

/** The audit text columns that record command params and responses. */
const AUDIT_TEXT_TRANSFORMS: Readonly<Record<string, ColumnTransform>> = {
  details_json: redactJsonText,
  before_json: redactJsonText,
  after_json: redactJsonText,
  error_message: redactJsonText,
};

/**
 * Every column whose value is transformed before it is stored, by table
 * (T13861): the SSoT for both the Drizzle `redactedText` column and the
 * sync apply path (apply write API, received rows, conflict and reconcile
 * comparisons), so a pulled segment stores and compares the same value a
 * local write would.
 */
export const COLUMN_TRANSFORMS: Readonly<
  Record<string, Readonly<Record<string, ColumnTransform>>>
> = {
  tasks_audit_log: AUDIT_TEXT_TRANSFORMS,
  audit_log: AUDIT_TEXT_TRANSFORMS,
  nexus_audit_log: {
    details_json: redactJsonText,
    error_message: redactJsonText,
  },
};

/**
 * A value as `table.column` stores it: the column's {@link COLUMN_TRANSFORMS}
 * entry applied to a string, anything else unchanged.
 *
 * @param table - The physical table name.
 * @param column - The physical column name.
 * @param value - The value to be written or compared.
 * @returns The value as stored.
 * @task T13861
 */
export function transformColumnValue<V>(table: string, column: string, value: V): V | string {
  const transform = COLUMN_TRANSFORMS[table]?.[column];
  return transform !== undefined && typeof value === 'string' ? transform(value) : value;
}

/**
 * A row's values as `table` stores them ({@link transformColumnValue} per
 * column). Returns the input object itself when the table has no transforms.
 *
 * @param table - The physical table name.
 * @param values - Column → value.
 * @returns Column → stored value.
 * @task T13861
 */
export function transformColumnValues<V>(
  table: string,
  values: Readonly<Record<string, V>>,
): Readonly<Record<string, V | string>> {
  const transforms = COLUMN_TRANSFORMS[table];
  if (transforms === undefined) return values;
  const out: Record<string, V | string> = {};
  for (const [column, value] of Object.entries(values)) {
    out[column] = transformColumnValue(table, column, value);
  }
  return out;
}
