/**
 * The question before a signed-out device's history is accepted (T16325).
 *
 * @task T16325
 * @epic T12322
 */

import type {
  ConfirmSignedOutHistory,
  SignedOutHistory,
} from '@cleocode/core/cloud/revoked-history.js';
import { promptAllowed } from './prompt-allowed.js';
import { ReadlineWizardIO } from './readline-wizard-io.js';
import { terminalSafe } from './terminal-safe.js';

const line = (d: SignedOutHistory) =>
  `  ${terminalSafe(d.name ?? 'a device without a name')} (${d.deviceId}), last seen ${d.lastSeenAt ?? 'unknown'}, wrote to ${d.streams.length} store(s)` +
  (d.refusedSnapshots > 0
    ? `; ${d.refusedSnapshots} snapshot(s) in its name do not verify and stay refused`
    : '');

/** Reading every store to its end can take a while, so say what is going on. */
export function tellSignedOutCheck(streams: number): void {
  process.stderr.write(
    `Checking what signed-out devices wrote, in ${streams} store(s). This can take a while.\n`,
  );
}

/** What the person reads before the yes. */
export function signedOutQuestion(found: readonly SignedOutHistory[]): string {
  return [
    'This data was written by a device that is signed out now:',
    ...found.map(line),
    'If it is yours, its data up to now is accepted and nothing it signs later. If it was stolen, that includes',
    'everything it sent before it was signed out.',
    '',
  ].join('\n');
}

/**
 * How to get the answer: the flag says yes, a terminal is asked, anything else gets no answer and the
 * command stops with the reason.
 *
 * @param flag - Whether `--accept-signed-out-devices` was given.
 * @returns The callback for core, or `undefined` when nobody can answer.
 */
export function confirmSignedOut(flag: boolean): ConfirmSignedOutHistory | undefined {
  if (flag) {
    return async (found) => {
      process.stderr.write(signedOutQuestion(found));
      return true;
    };
  }
  if (!promptAllowed()) return undefined;
  return async (found) => {
    const io = new ReadlineWizardIO(process.stdin, process.stderr);
    try {
      process.stderr.write(signedOutQuestion(found));
      return await io.confirm('Is this your device, and do you accept its data?', false);
    } finally {
      io.close();
    }
  };
}
