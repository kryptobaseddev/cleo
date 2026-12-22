/**
 * In-memory stand-in for the SQL side of `DataAccessor.loadSessions` and
 * `DataAccessor.countSessions` (T14860), for tests that mock the accessor with
 * a fixed row list. It applies the row-narrowing, ordering and window fields
 * of a SessionLoadFilter the way the SQLite accessor does.
 *
 * @task T14860
 */

import type { Session, SessionLoadFilter } from '@cleocode/contracts';

/** Apply a session filter (rows, newest-first window) to an in-memory list. */
export function applySessionFilter(
  rows: readonly Session[],
  filter?: SessionLoadFilter,
): Session[] {
  let out = [...rows];
  if (!filter) return out;
  if (filter.id !== undefined) out = out.filter((s) => s.id === filter.id);
  if (filter.status !== undefined) out = out.filter((s) => s.status === filter.status);
  if (filter.scopeType !== undefined) out = out.filter((s) => s.scope.type === filter.scopeType);
  if (filter.excludeStatus !== undefined)
    out = out.filter((s) => s.status !== filter.excludeStatus);
  if (filter.newestStarted) {
    const { limit = out.length, offset = 0 } = filter.newestStarted;
    out.sort(
      (a, b) =>
        Date.parse(b.startedAt) - Date.parse(a.startedAt) ||
        (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
    );
    out = out.slice(offset, offset + limit);
  }
  return out;
}

/** Count the rows a filter matches, ignoring any window. */
export function countSessionRows(rows: readonly Session[], filter?: SessionLoadFilter): number {
  const { newestStarted: _window, newestEnded: _ended, ...narrowing } = filter ?? {};
  return applySessionFilter(rows, narrowing).length;
}
