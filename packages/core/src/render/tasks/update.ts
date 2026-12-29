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
import type { RetiredHoldReceipt } from '../../tasks/update.js';
import { BOLD, DIM, GREEN, NC } from './colors.js';

/** Render update result. */
export function renderUpdate(data: Record<string, unknown>, quiet: boolean): string {
  const task = data['task'] as Task | undefined;
  const changes = data['changes'] as string[] | Record<string, unknown> | undefined;

  if (!task) return 'No task updated.';
  if (quiet) return task.id;

  // A STOP or HOLD this save retired comes before anything else it reports (T15717).
  const retired = data['retiredHolds'] as RetiredHoldReceipt[] | undefined;
  const lines = (retired ?? []).flatMap(({ id, text, author, keep, undo }) => [
    `${BOLD}Retired hold ${id}${NC} (${author}): ${text}`,
    ...(keep ? [`  Keep it: save the checkpoint again with ${keep}`] : []),
    `  Put it back: ${undo}`,
  ]);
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
