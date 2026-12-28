/**
 * Human renderer for `cleo doctor`.
 *
 * Migrated from `packages/cleo/src/cli/renderers/system.ts` (T10131 — B6).
 *
 * @task T9393
 * @task T10131
 */

import type { WorktreeRecoveryEntry, WorktreeRecoverySummary } from '@cleocode/contracts/doctor.js';
import type { TaskOpenAfterMerge } from '@cleocode/contracts/operations/worktree.js';
import { BOLD, DIM, GREEN, NC, RED, YELLOW } from '../colors.js';

/** Show every recovery row, including unavailable checks and paths with control characters. */
function renderWorktree(entry: WorktreeRecoveryEntry): string {
  const lines = [
    `${entry.taskId ?? 'unbound'}  ${JSON.stringify(entry.path)}  ${entry.branch ?? 'detached'}`,
  ];
  if (entry.missingUpstream) lines.push('  Missing upstream');
  if (entry.mergeInProgress) lines.push('  Merge in progress');
  if (entry.rebaseInProgress) lines.push('  Rebase in progress');
  for (const path of entry.dirtyTracked ?? []) lines.push('  Tracked    ' + JSON.stringify(path));
  for (const path of entry.untracked ?? []) lines.push('  Untracked  ' + JSON.stringify(path));
  for (const commit of entry.localOnlyCommits ?? []) lines.push('  Local      ' + commit);
  if (entry.unassessed.length) lines.push('  Unchecked  ' + entry.unassessed.join(', '));
  return lines.join('\n');
}

/**
 * Render a diagnostic report or the checkout inventory.
 *
 * @remarks
 * Recovery rows quote paths so embedded line breaks cannot split a file name across rows.
 *
 * @param data - Doctor output.
 * @param quiet - Return only the overall status or checkout count.
 * @returns Human-readable diagnostic text.
 * @example
 * ```ts
 * renderDoctor({ overall: 'pass' }, true);
 * ```
 */
export function renderDoctor(data: Record<string, unknown>, quiet: boolean): string {
  const summary = data['summary'] as WorktreeRecoverySummary | undefined;
  if (summary?.command === 'cleo doctor worktrees' && Array.isArray(data['worktrees'])) {
    const rows: WorktreeRecoveryEntry[] = data['worktrees'];
    if (quiet) return String(summary.total);
    const open = data['openAfterMerge'] as TaskOpenAfterMerge[] | null | undefined;
    const openLines =
      open === null
        ? ['Tasks still pending after their merge: not checked, the task store is unavailable']
        : (open ?? []).map(
            (task) =>
              `${task.taskId}  still pending after merge of ${task.prNumbers.map((n) => `#${n}`).join(', ')}`,
          );
    return [...rows.map(renderWorktree), ...openLines].join('\n');
  }
  // T9393-followup: dispatcher returns `overall: 'pass'|'warning'|'fail'`,
  // per-check `status: 'pass'|'warn'|'fail'`. The previous implementation read
  // `healthy` (never set) so every check rendered as red ✗ regardless of state.
  const overall = (data['overall'] as string | undefined) ?? 'unknown';
  const version = data['version'] as string | undefined;
  const installation = data['installation'] as string | undefined;
  const checks = data['checks'] as Array<Record<string, unknown>> | undefined;

  if (quiet) {
    return overall;
  }

  const lines: string[] = [];
  const statusBadge =
    overall === 'pass'
      ? `${GREEN}${BOLD}HEALTHY${NC}`
      : overall === 'warning'
        ? `${YELLOW}${BOLD}DEGRADED${NC}`
        : overall === 'fail'
          ? `${RED}${BOLD}UNHEALTHY${NC}`
          : `${DIM}${overall.toUpperCase()}${NC}`;

  lines.push(`System Status: ${statusBadge}`);
  if (version) lines.push(`  ${DIM}Version:${NC} ${version}`);
  if (installation) lines.push(`  ${DIM}Installation:${NC} ${installation}`);

  if (checks && checks.length > 0) {
    let passCount = 0;
    let warnCount = 0;
    let failCount = 0;
    let incompleteCount = 0;
    for (const c of checks) {
      const s = c['status'] as string;
      if (s === 'pass') passCount++;
      else if (s === 'warn' || s === 'warning') warnCount++;
      else if (s === 'info') incompleteCount++;
      else failCount++;
    }
    lines.push(
      `  ${DIM}Checks:${NC} ${GREEN}${passCount} pass${NC} · ${YELLOW}${warnCount} warn${NC} · ${RED}${failCount} fail${NC}` +
        (incompleteCount > 0 ? ` · ${DIM}${incompleteCount} incomplete${NC}` : ''),
    );
    lines.push('');
    for (const check of checks) {
      const status = check['status'] as string;
      const name = check['name'] as string | undefined;
      const message = check['message'] as string;
      const icon =
        status === 'pass'
          ? `${GREEN}✓${NC}`
          : status === 'warn' || status === 'warning'
            ? `${YELLOW}⚠${NC}`
            : status === 'info'
              ? `${DIM}?${NC}`
              : `${RED}✗${NC}`;
      const label = name ? `${BOLD}${name}${NC}` : '';
      lines.push(`  ${icon} ${label}${label && message ? ` — ${message}` : message}`);
    }
  }

  return lines.join('\n');
}
