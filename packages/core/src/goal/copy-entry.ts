/**
 * Detached worker of the goal copy (T16589), started by
 * `copyChangedGoalsInBackground`. Failures go to the CLEO log; the goal stays
 * marked as changed, so the next turn end tries again.
 *
 * argv: `<projectRoot>`
 *
 * @task T16589
 */

import { copyGoals } from './copy.js';

const projectRoot = process.argv[2];
if (!projectRoot) {
  process.stderr.write('goal copy worker: missing <projectRoot> argument\n');
  process.exit(2);
}
await copyGoals(projectRoot).catch(() => undefined);
// Store handles keep the event loop alive; the work is done.
process.exit(0);
