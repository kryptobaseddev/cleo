/**
 * Detached worker of the goal copy (T16589), started by `startGoalCopy`. Failures go to
 * the CLEO log; the goal stays marked as changed, so the next turn end tries again.
 *
 * argv: `<checkout>...`
 *
 * @task T16589
 */

import { getLogger } from '../logger.js';
import { copyGoals } from './copy.js';

/** A copy of another checkout may hold the lock: longer than one export may take. */
const WAIT_MS = 60_000;

const checkouts = process.argv.slice(2);
if (checkouts.length === 0) {
  process.stderr.write('goal copy worker: missing <checkout> argument\n');
  process.exit(2);
}
for (const checkout of checkouts)
  try {
    if ((await copyGoals(checkout, { wait: WAIT_MS })) === null)
      getLogger('goal').warn({ checkout }, 'goals not stored: another copy still runs');
  } catch (err) {
    getLogger('goal').warn({ checkout, err }, 'goals not stored');
  }
// Store handles keep the event loop alive; the work is done.
process.exit(0);
