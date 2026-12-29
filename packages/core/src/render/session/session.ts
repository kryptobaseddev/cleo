/**
 * Human renderer for `cleo session`.
 *
 * Migrated from `packages/cleo/src/cli/renderers/system.ts` (T10131 — B6).
 *
 * @task T4666
 * @task T10131
 */

import type {
  SessionJobInspection,
  SessionStatusResult,
} from '@cleocode/contracts/operations/session.js';
import { BOLD, DIM, GREEN, NC } from '../colors.js';
import { formatLabel } from '../format-label.js';
import { renderGeneric } from './generic.js';

/**
 * Render `cleo session job list` and `cleo session board` (a crash checkpoint lists its jobs):
 * the generic view, then why each held job waits and how to lift its hold.
 *
 * @task T16039
 * @task T16040
 */
export function renderJobList(data: Record<string, unknown>, quiet: boolean): string {
  const lines = [renderGeneric(data, quiet)];
  if (quiet) return lines.join('');
  const jobs = Array.isArray(data['jobs']) ? (data['jobs'] as SessionJobInspection[]) : [];
  for (const job of jobs) {
    if (!job.restartHold) continue;
    lines.push(`${BOLD}${job.id} on hold:${NC} ${job.restartHold.reason}`);
    lines.push(`  ${DIM}Lift the hold:${NC} ${job.releaseCommand}`);
  }
  return lines.join('\n');
}

/** Render the CLI session wrapper, a session list or a flat session record. */
export function renderSession(data: Record<string, unknown>, quiet: boolean): string {
  const result = data['session'];
  if (result && typeof result === 'object' && 'hasActiveSession' in result) {
    if ('unbound' in result && result.unbound) {
      const fix =
        'fix' in result && typeof result.fix === 'string' ? result.fix : 'Run cleo session start.';
      return quiet ? '' : `No session is bound. ${fix}`;
    }
    const selected = 'session' in result && result.session;
    if (selected && typeof selected === 'object' && 'id' in selected) {
      const memory = (result as SessionStatusResult).memory;
      return renderSession(
        {
          sessionId: selected.id,
          status: 'status' in selected ? selected.status : undefined,
          bindingSource: 'bindingSource' in result ? result.bindingSource : undefined,
          memory:
            memory &&
            `${memory.created} stored, ${memory.merged} merged, ${memory.pending} queued, ${memory.rejected} refused, ${memory.errors} failed`,
        },
        quiet,
      );
    }
  }
  const sessionId = data['sessionId'] as string | undefined;
  const status = data['status'] as string | undefined;
  const sessions = data['sessions'] as Array<Record<string, unknown>> | undefined;

  // Session list
  if (sessions) {
    if (quiet) return sessions.map((s) => String(s['id'])).join('\n');
    const lines: string[] = [];
    lines.push(`${BOLD}Sessions (${sessions.length})${NC}`);
    for (const s of sessions) {
      const active = s['active'] as boolean | undefined;
      const icon = active ? `${GREEN}●${NC}` : `${DIM}○${NC}`;
      lines.push(`  ${icon} ${BOLD}${s['id']}${NC}${active ? ' (active)' : ''}`);
    }
    return lines.join('\n');
  }

  // Single session
  if (!sessionId) {
    return quiet ? '' : 'No active session.';
  }

  if (quiet) return sessionId;

  const lines: string[] = [];
  lines.push(`${BOLD}Session:${NC} ${sessionId}`);
  if (status) lines.push(`  ${DIM}Status:${NC} ${status}`);

  // Render any other fields
  for (const [key, val] of Object.entries(data)) {
    if (key === 'sessionId' || key === 'status') continue;
    if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
      lines.push(`  ${DIM}${formatLabel(key)}:${NC} ${String(val)}`);
    }
  }

  return lines.join('\n');
}
