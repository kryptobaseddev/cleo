import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { CleoError } from '../errors.js';
import type { GateResult } from './extraction-gate.js';

/** A citation may already have committed. A missing target is never a new row. */
export function typedStoreError(kind: 'learning' | 'pattern', gate: GateResult): CleoError {
  const unavailable = gate.action === 'merged';
  const message = unavailable
    ? `The ${kind} merge target is unavailable. Check ${gate.id ?? 'the original entry'} before retrying.`
    : `No ${kind} stored (${gate.action}): ${gate.reason}`;
  // @sync-invariant none:local-only format the unsuccessful store response without validating or mutating replicated state
  return new CleoError(unavailable ? ExitCode.NOT_FOUND : ExitCode.VALIDATION_ERROR, message, {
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
