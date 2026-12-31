import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { CleoError } from '../errors.js';
import type { GateResult } from './extraction-gate.js';

/** Why a normalized duplicate was merged; the same text leaves nothing to compare by meaning (T16150). */
export const NORMALIZED_DUPLICATE = 'normalized-duplicate (same text, so not compared by meaning)';

/** A citation may already have committed. A missing target is never a new row. */
export function typedStoreError(kind: 'learning' | 'pattern', gate: GateResult): CleoError {
  const unavailable = gate.action === 'merged';
  const message = unavailable
    ? `The ${kind} merge target is unavailable. Check ${gate.id ?? 'the original entry'} before retrying.`
    : `No ${kind} stored (${gate.action}): ${gate.reason}`;
  let fix = 'Review the gate reason and source before retrying. No new entry was saved.';
  if (unavailable && gate.id) {
    fix = `Check the existing entry with cleo memory fetch ${gate.id} before retrying. The merge may have committed.`;
  } else if (gate.action === 'pending') {
    fix = 'Check the source evidence before resubmitting. Pending entries are not queued.';
  } else if (gate.reason === 'noise-prefix') {
    fix = 'Use a meaningful context for the pattern. Omit automatic activity logs.';
  }
  // @sync-invariant none:local-only format the unsuccessful store response without validating or mutating replicated state
  return new CleoError(unavailable ? ExitCode.NOT_FOUND : ExitCode.VALIDATION_ERROR, message, {
    fix,
    codeName: kind === 'learning' ? 'E_LEARNING_STORE' : 'E_PATTERN_STORE',
    details: {
      field: kind === 'learning' ? 'insight' : 'pattern',
      stored: false,
      gateAction: gate.action,
      gateReason: gate.reason,
      ...(gate.id ? { id: gate.id } : {}),
    },
  });
}
