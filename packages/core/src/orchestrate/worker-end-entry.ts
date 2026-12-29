/**
 * Detached process that ends a worker whose task was closed while it still wrote its report
 * (T16366), started by `endTaskWorker`. Arguments: project root and task id. It stops shortly after
 * the worker's time is up; whatever is left then waits for the next `cleo orchestrate status`.
 *
 * @task T16366
 */

import { endDueWorkers, WORKER_REPORT_WAIT_MS } from './worker-finish.js';

const [projectRoot, taskId] = process.argv.slice(2);
const stopAt = Date.now() + WORKER_REPORT_WAIT_MS + 15_000;
while (projectRoot && taskId && Date.now() < stopAt) {
  const left = await endDueWorkers(projectRoot, taskId).catch(() => 1);
  if (left === 0) break;
  await new Promise((resolve) => setTimeout(resolve, 3_000));
}
process.exit(0);
