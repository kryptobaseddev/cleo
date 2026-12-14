/**
 * Date normalization for memory rows (T14900).
 *
 * A row written on this device carries SQLite's `YYYY-MM-DD HH:MM:SS` default,
 * while the same row received by sync carries ISO-8601 (`...T...Z`). Retrieval
 * output uses one format, ISO-8601 UTC, on every device.
 *
 * @task T14900
 */

/** `strftime` format of {@link toIsoUtc}'s output, for normalizing a stored column in SQL. */
export const ISO_UTC_SQL_FORMAT = '%Y-%m-%dT%H:%M:%fZ';

const SQLITE_UTC = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(\.\d+)?$/;

/**
 * Normalize a stored brain timestamp to ISO-8601 UTC.
 *
 * @param value - A stored timestamp: SQLite `datetime('now')` form, ISO-8601, or empty.
 * @returns ISO-8601 UTC with milliseconds when the value is a SQLite UTC
 *   timestamp; any other value (ISO already, date-only, empty) unchanged.
 * @example
 * ```ts
 * toIsoUtc('2026-12-14 05:40:51'); // '2026-12-14T05:40:51.000Z'
 * ```
 */
export function toIsoUtc(value: string): string {
  const m = SQLITE_UTC.exec(value);
  if (!m) return value;
  const ms = ((m[3] ?? '.000') + '00').slice(1, 4);
  return m[1] + 'T' + m[2] + '.' + ms + 'Z';
}

/**
 * Normalize a `--since` / date-range bound so it compares correctly against
 * dates that {@link toIsoUtc} printed. A SQLite-form bound
 * (`2026-12-14 05:00:00`) would otherwise compare a space against the `T` of
 * an ISO date and shift the boundary within that day. A date-only bound
 * (`2026-12-14`) is kept as is: as a lower bound it means "from the start of
 * that day", which already holds for ISO strings.
 *
 * @param value - The bound as the caller gave it, or undefined.
 * @returns The bound in ISO-8601 UTC when it was SQLite-form; otherwise unchanged.
 */
export function isoBound(value: string | undefined): string | undefined {
  return value === undefined ? undefined : toIsoUtc(value);
}

/**
 * Copy a stored brain row with its timestamp fields (`createdAt`,
 * `updatedAt`, `extractedAt`, any key ending in `At`) in ISO-8601 UTC, so
 * `memory fetch` prints the same date as `memory find` for a local row.
 *
 * @param row - A row as the accessor returned it.
 * @returns A shallow copy; non-timestamp fields and non-string values are untouched.
 */
export function withIsoDates<T extends object>(row: T): T {
  const out: Record<string, unknown> = { ...(row as Record<string, unknown>) };
  for (const [key, value] of Object.entries(out)) {
    if (typeof value === 'string' && key.endsWith('At')) out[key] = toIsoUtc(value);
  }
  return out as T;
}
