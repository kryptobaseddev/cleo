/**
 * goal/v1 runtime helpers that open-goal keeps beside its types: host-check
 * detection, priority weight and the gate a check can prove.
 *
 * Ported verbatim from CLEO Goal (open-goal) `src/contract/types.ts` at
 * f2c49d53ef3f1199d4e568f88eab2b0ce84983d1 (ADR-097 A1 §3, T15397). They live
 * in core, not contracts, because contracts holds no runtime logic (gate 10).
 *
 * @module @cleocode/core/goal/contract/helpers
 * @epic T15359
 * @task T15397
 */

import type {
  GoalCheck as Check,
  GoalCleoGate as CleoGate,
  GoalPriority as Priority,
} from '@cleocode/contracts/goal-contract.js';
import { GOAL_HOST_CHECK_KINDS as HOST_KINDS } from '@cleocode/contracts/goal-contract.js';

/** Whether the host itself runs this check (command, file, contains, absent or diff). */
export const isHostCheck = (check: Check): boolean =>
  (HOST_KINDS as readonly string[]).includes(check.kind);

/** T061 sort weight: high first, absent last, ties by updatedAt descending. */
export const priorityWeight = (p?: Priority): number =>
  p === 'high' ? 3 : p === 'medium' ? 2 : p === 'low' ? 1 : 0;

/**
 * T171: the gate whose evidence CAN demonstrate a criterion, decided by the
 * criterion's OWN check (never its position). `diff` (a pass means paths are
 * UNCHANGED), a verifier verdict and a human sign-off prove no CLEO gate.
 */
export const gateForCheck = (check: Check): CleoGate | undefined => {
  if (check.kind === 'command')
    return /\btypecheck\b|\blint\b/.test(check.run) ? 'qaPassed' : 'testsPassed';
  if (check.kind === 'file' || check.kind === 'contains' || check.kind === 'absent')
    return 'implemented';
  return undefined;
};
