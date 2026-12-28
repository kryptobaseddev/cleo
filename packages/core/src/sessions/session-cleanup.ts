/**
 * Remove orphaned sessions and clean up stale data.
 *
 * @task T4782
 * @task T2304
 * @epic T4654
 */

import { getRawConfigValue } from '../config.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { sessionLastSeenMs } from '../store/session-store.js';
import { autoEndNote, sessionsWithRunningProgram } from './auto-end.js';

/** Default auto-end threshold when no config is set (7 days). */
const DEFAULT_AUTO_END_DAYS = 7;

/**
 * Remove orphaned sessions, auto-end stale active sessions, and clean up stale data.
 *
 * Stale active sessions (no activity beyond the configured threshold) are
 * transitioned to 'ended' with an auto-end note. The threshold is read from
 * `retention.autoEndActiveAfterDays` in the project config (default: 7 days).
 * A session whose recorded program still runs is kept (T16284).
 *
 * @task T2304
 */
export async function cleanupSessions(
  projectRoot: string,
): Promise<{ removed: string[]; autoEnded: string[]; cleaned: boolean }> {
  const accessor = await getTaskAccessor(projectRoot);

  const sessions = await accessor.loadSessions();

  if (sessions.length === 0) {
    return { removed: [], autoEnded: [], cleaned: false };
  }

  const removed: string[] = [];
  const autoEnded: string[] = [];

  // Read auto-end threshold from config
  const configDays = await getRawConfigValue('retention.autoEndActiveAfterDays', projectRoot);
  const autoEndDays =
    typeof configDays === 'number' && configDays > 0 ? configDays : DEFAULT_AUTO_END_DAYS;
  const autoEndMs = autoEndDays * 24 * 60 * 60 * 1000;
  const now = Date.now();

  const idle = sessions.filter(
    (s) => s.status === 'active' && now - sessionLastSeenMs(s) > autoEndMs,
  );
  const running = await sessionsWithRunningProgram(
    projectRoot,
    idle.map((s) => s.id),
    now,
  );

  for (const session of idle) {
    if (running.has(session.id)) continue;
    // Auto-end stale active sessions (T2304)
    const reason = `session exceeded ${autoEndDays}-day inactivity threshold`;
    const at = new Date().toISOString();
    session.status = 'ended';
    session.endedAt = at;
    session.notes = [
      ...(session.notes ?? []),
      `Auto-ended: ${reason}`,
      autoEndNote({ reason, at }),
    ];
    autoEnded.push(session.id);
    await accessor.upsertSingleSession(session);
  }

  for (const session of sessions) {
    // Identify archived sessions to remove
    if ((session.status as string) === 'archived') {
      removed.push(session.id);
    }
  }

  // Remove archived sessions
  for (const id of removed) {
    await accessor.removeSingleSession(id);
  }

  return { removed, autoEnded, cleaned: removed.length > 0 || autoEnded.length > 0 };
}
