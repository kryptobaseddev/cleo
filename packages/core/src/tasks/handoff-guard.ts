/**
 * The one refusal of a hand-written lead handoff (T16164). Code placed in `packages/core/` per
 * Package-Boundary Check, verified against AGENTS.md.
 *
 * @task T16164
 */
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { CleoError } from '../errors.js';
import { isHandoffNote } from '../sessions/handoff-note.js';

/**
 * Refuse a plain note that is written as a lead handoff or its retirement. Only the checkpoint
 * flags save one, because they check who saves it.
 *
 * @param notes - The note texts a command was given.
 * @throws CleoError when one of them would save or retire a handoff.
 * @example
 * ```ts
 * refuseHandoffText(options.notes);
 * ```
 */
export function refuseHandoffText(...notes: readonly (string | undefined)[]): void {
  if (!notes.some((note) => note && isHandoffNote(note))) return;
  // @sync-invariant none:input-shape A plain note never replaces or retires a handoff.
  throw new CleoError(
    ExitCode.VALIDATION_ERROR,
    'A plain note cannot save or retire a lead handoff.',
    {
      fix: 'Use cleo update <taskId> with --checkpoint-pr <number> or --checkpoint-task <id> to save one, --retire-handoff --reason "<why>" to retire it.',
    },
  );
}
