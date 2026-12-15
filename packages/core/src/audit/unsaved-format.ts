/**
 * Pure human formatter for the unsaved-work sweep (T14777). Kept apart from
 * unsaved.ts so the CLI renderer imports no git, fs or worktree code (arch gate 39).
 *
 * @task T14777
 */
import type { UnsavedReport } from './unsaved.js';

/**
 * Human lines for a sweep: every row with its save command, then every warning (T14777).
 *
 * @param reports - Sweep results.
 * @returns Lines to print.
 */
export function formatUnsavedHuman(reports: readonly UnsavedReport[]): string[] {
  const out: string[] = [];
  const total = reports.reduce((n, r) => n + r.rows.length, 0);
  out.push(total === 0 ? 'Nothing unsaved.' : total + ' unsaved item(s):');
  for (const r of reports) {
    for (const row of r.rows) {
      out.push('  ' + row.kind + ' ' + row.ref + ' — ' + row.detail);
      out.push('    save: ' + row.save);
    }
    for (const w of r.warnings) out.push('  warning (' + r.repo + '): ' + w);
    if (r.ignored.length > 0)
      out.push('  ' + r.ignored.length + ' row(s) hidden by .cleo/unsaved-ignore');
    if (r.remoteNoPr === 'skipped')
      out.push(
        '  note (' +
          r.repo +
          '): remote branches not checked (no origin default branch, or gh unavailable)',
      );
  }
  return out;
}
