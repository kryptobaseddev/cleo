/**
 * Human-readable renderer for `cleo update` — task updated.
 *
 * Migrated verbatim from `packages/cleo/src/cli/renderers/tasks.ts` per the
 * Human Render Contract (ADR-077). Behavior unchanged.
 *
 * @task T10133
 * @epic T10114
 */

import type { Task, TasksUpdateQueryResult } from '@cleocode/contracts';
import type { KeptHold } from '../../tasks/update.js';
import { BOLD, DIM, GREEN, NC } from './colors.js';

/** Render update result. */
export function renderUpdate(data: Record<string, unknown>, quiet: boolean): string {
  const task = data['task'] as Task | undefined;
  const changes = data['changes'] as string[] | Record<string, unknown> | undefined;

  if (!task) return 'No task updated.';
  if (quiet) return task.id;

  // A STOP or HOLD the new checkpoint does not name still stands (T16632).
  const kept = data['keptHolds'] as KeptHold[] | undefined;
  const lines = (kept ?? []).map(({ id, text }) => `${BOLD}Still held ${id}${NC}: ${text}`);
  if (kept?.length)
    lines.push(
      '  End one: cleo session directive retire <id> --reason "<the decision that ends it>"',
    );
  lines.push(`${GREEN}Updated:${NC} ${BOLD}${task.id}${NC} ${task.title}`);

  if (Array.isArray(changes) && changes.length > 0) {
    lines.push(`  ${DIM}Changed:${NC} ${changes.join(', ')}`);
  } else if (changes && typeof changes === 'object' && Object.keys(changes).length > 0) {
    for (const [key, val] of Object.entries(changes)) {
      lines.push(`  ${DIM}${key}:${NC} ${String(val)}`);
    }
  }

  const holds = data['noteHolds'] as TasksUpdateQueryResult['noteHolds'];
  if (holds?.recognized.length)
    lines.push(`  Holds recognized in notes ${holds.recognized.join(', ')}`);
  if (holds?.notesOnly.length) lines.push(`  Notes only (${holds.notesOnly.join(', ')})`);
  if (holds?.ifHold) lines.push(`  To record a hold, run ${holds.ifHold}`);
  return lines.join('\n');
}
