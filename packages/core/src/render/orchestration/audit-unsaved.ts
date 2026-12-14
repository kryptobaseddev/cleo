/**
 * Human renderer for `cleo audit unsaved`: every row with its save command, then the
 * warnings, so --human shows what the JSON shows (T14777).
 *
 * @task T14777
 */

import type { UnsavedReport } from '../../audit/unsaved.js';
import { formatUnsavedHuman } from '../../audit/unsaved-format.js';

/**
 * Render an unsaved sweep for people.
 *
 * @param data - The command's data: `{ total, reports }`.
 * @param quiet - Quiet mode prints nothing.
 * @returns The rows, save commands and warnings.
 */
export function renderAuditUnsaved(data: Record<string, unknown>, quiet: boolean): string {
  if (quiet) return '';
  const reports = Array.isArray(data['reports']) ? (data['reports'] as UnsavedReport[]) : [];
  return formatUnsavedHuman(reports).join('\n');
}
