/**
 * This computer's answer to the first setup's question, Cleo Nexus or only
 * this computer (T16373): `<cleoHome>/state/nexus-setup.json`. The `state`
 * directory never enters a vault snapshot, so a restored global store cannot
 * answer for another computer.
 *
 * @task T16373
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { OnboardingSyncChoice } from '@cleocode/contracts';
import { getCleoHome } from '../paths.js';

const answerPath = (): string => path.join(getCleoHome(), 'state', 'nexus-setup.json');

/**
 * The stored answer.
 *
 * @returns The answer, or `null` when nobody answered yet (or the file is unreadable).
 */
export function readNexusSetupAnswer(): OnboardingSyncChoice | null {
  try {
    const { sync } = JSON.parse(readFileSync(answerPath(), 'utf8')) as { sync?: string };
    return sync === 'local_only' || sync === 'cloud_sync' ? sync : null;
  } catch {
    return null;
  }
}

/**
 * Store the answer; the question does not come back on this computer.
 *
 * @param sync - The answer.
 */
export function saveNexusSetupAnswer(sync: OnboardingSyncChoice): void {
  mkdirSync(path.dirname(answerPath()), { recursive: true });
  writeFileSync(answerPath(), `${JSON.stringify({ sync })}\n`);
}
