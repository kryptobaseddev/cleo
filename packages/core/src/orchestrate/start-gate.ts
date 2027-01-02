/**
 * The start gate of a new worker, seen from its folder (T16855).
 *
 * The spawn adapter holds the process at the gate until CLEO stored it on the worker record. When
 * the starting process dies in between, whoever looks at the task next reads the gate here and
 * finishes or takes back that start. The waiting process is the only one that can run the harness,
 * so the signal can be given again without a second start.
 *
 * @module orchestrate/start-gate
 * @task T16855
 */

import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { START_GATE_FILES } from '@cleocode/contracts/spawn.js';

/** `waiting`: no signal yet. `released`: signalled, not confirmed. `passed`: confirmed, or the gate is gone. */
export type StartGateState = 'waiting' | 'released' | 'passed';

/**
 * Read a gate.
 *
 * @param dir - The gate's folder.
 * @returns Its state.
 */
export function readStartGate(dir: string): StartGateState {
  if (!existsSync(dir) || existsSync(join(dir, START_GATE_FILES.ack))) return 'passed';
  return existsSync(join(dir, START_GATE_FILES.release)) ? 'released' : 'waiting';
}

/**
 * Let the waiting process run its harness, or end it without.
 *
 * @param dir - The gate's folder; nothing happens when it is gone, since the process then ends itself.
 * @param signal - Which of the two.
 */
export function signalStartGate(dir: string, signal: 'release' | 'abort'): void {
  if (existsSync(dir)) writeFileSync(join(dir, START_GATE_FILES[signal]), '1', { mode: 0o600 });
}
