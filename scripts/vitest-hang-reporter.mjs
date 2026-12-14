/**
 * Vitest reporter that records which test files are running right now.
 *
 * A unit shard that hangs prints nothing, and a job killed by its timeout
 * loses its log, so the file that hung was never named (T14776 shard 6, T14864
 * shard 2: 55 minutes each, no culprit). 'ci-flaky-quarantine.mjs run' passes
 * this reporter and a state file (VITEST_HANG_STATE); when vitest is silent
 * for too long it reads the file and names every file still in flight.
 *
 * The state is rewritten on every module start and end, so it is always the
 * set of started-but-not-finished test files with their start times.
 *
 * @task T14902
 */

import { writeFileSync } from 'node:fs';

export default class HangStateReporter {
  constructor() {
    /** @type {Map<string, number>} */
    this.inFlight = new Map();
  }

  /** @param {{ moduleId?: string, relativeModuleId?: string }} mod */
  onTestModuleStart(mod) {
    this.inFlight.set(mod.relativeModuleId ?? mod.moduleId ?? '?', Date.now());
    this.flush();
  }

  /** @param {{ moduleId?: string, relativeModuleId?: string }} mod */
  onTestModuleEnd(mod) {
    this.inFlight.delete(mod.relativeModuleId ?? mod.moduleId ?? '?');
    this.flush();
  }

  flush() {
    const file = process.env.VITEST_HANG_STATE;
    if (!file) return;
    try {
      const running = [...this.inFlight].map(([name, startedAt]) => ({ file: name, startedAt }));
      writeFileSync(file, JSON.stringify({ running }));
    } catch {
      // best effort: a state file that cannot be written must not fail the run
    }
  }
}
