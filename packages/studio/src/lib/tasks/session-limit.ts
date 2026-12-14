/**
 * The `limit` of GET /api/tasks/sessions (T14876).
 *
 * The route used `Math.min(Number(raw), 200)`: `?limit=-1` passed through and
 * SQLite reads a negative LIMIT as "no limit", so one request listed the whole
 * sessions table; `?limit=abc` became NaN, which core also read as no limit.
 *
 * @param raw - The raw query value, or null when absent.
 * @returns A whole number from 1 to 200; 50 when absent, 0 or not a number.
 * @task T14876
 */
export function parseSessionLimit(raw: string | null | undefined): number {
  const n = Math.trunc(Number(raw ?? ''));
  if (!Number.isFinite(n) || n === 0) return 50;
  return Math.min(Math.max(n, 1), 200);
}
