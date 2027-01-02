import type { SQLInputValue, SQLOutputValue, StatementSync } from 'node:sqlite';

/**
 * Type-safe wrapper for {@link StatementSync.all} — centralizes the
 * `as unknown as` cast required by node:sqlite's untyped return type.
 */
export function typedAll<T>(stmt: StatementSync, ...params: SQLInputValue[]): T[] {
  return stmt.all(...params) as unknown as T[];
}

/**
 * Type-safe wrapper for {@link StatementSync.get} — centralizes the
 * `as unknown as` cast required by node:sqlite's untyped return type.
 */
export function typedGet<T>(stmt: StatementSync, ...params: SQLInputValue[]): T | undefined {
  return stmt.get(...params) as unknown as T | undefined;
}

/**
 * A raw row in the shape project fetch returns (the drizzle row): camelCase
 * keys, `verified` and `actionable` as booleans.
 *
 * @param row - A `SELECT *` row of a brain memory table.
 * @returns The same values under the drizzle property names.
 * @internal
 */
export function camelRow(
  row: Record<string, SQLOutputValue>,
): Record<string, SQLOutputValue | boolean> {
  const out: Record<string, SQLOutputValue | boolean> = {};
  for (const [key, value] of Object.entries(row)) {
    out[key.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase())] =
      key === 'verified' || key === 'actionable' ? value === 1 : value;
  }
  return out;
}
