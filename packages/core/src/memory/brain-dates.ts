/**
 * Date normalization for memory rows (T14900).
 *
 * A row written on this device carries SQLite's `YYYY-MM-DD HH:MM:SS` default,
 * while the same row received by sync carries ISO-8601 (`...T...Z`). Retrieval
 * output uses one format, ISO-8601 UTC, on every device.
 *
 * @task T14900
 */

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
