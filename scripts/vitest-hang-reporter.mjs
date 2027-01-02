/**
 * Vitest reporter that records which test files are running right now.
 *
 * A unit shard that hangs prints nothing, and a job killed by its timeout
 * loses its log, so the file that hung was never named (T14776 shard 6, T14864
 * shard 2: 55 minutes each, no culprit). 'ci-flaky-quarantine.mjs run' passes
 * this reporter and a state file (VITEST_HANG_STATE); when vitest is silent
 * for too long it reads the file and names every file still in flight.
 *
 * A file is tracked from the moment it is QUEUED for a worker, not from when
 * its tests start: vitest reports onTestModuleStart only after the file's
 * module has loaded, so a hang while a file is still loading (a top-level
 * await, an import that never resolves) was not named before (T14902 nit 3).
 * A queued file is 'loading' until it starts, then 'running' until it ends.
 *
 * It also records how long each file held its worker, from queued to ended
 * (VITEST_FILE_DURATIONS). vitest's JSON report counts only the tests: a file
 * that spends 60 s in 'beforeAll' reads as 0 s there, so the duration-balanced
 * shards treated it as free.
 *
 * @task T14902
 */

import { writeFileSync } from 'node:fs';

export default class HangStateReporter {
  constructor() {
    /** @type {Map<string, { startedAt: number, phase: string }>} */
    this.inFlight = new Map();
    /** @type {Record<string, number>} Worker time (ms) by absolute module path. */
    this.durations = {};
  }

  /** @param {{ moduleId?: string, relativeModuleId?: string }} mod */
  name(mod) {
    return mod.relativeModuleId ?? mod.moduleId ?? '?';
  }

  /** @param {{ moduleId?: string, relativeModuleId?: string }} mod */
  onTestModuleQueued(mod) {
    if (!this.inFlight.has(this.name(mod)))
      this.inFlight.set(this.name(mod), { startedAt: Date.now(), phase: 'loading' });
    this.flush();
  }

  /** @param {{ moduleId?: string, relativeModuleId?: string }} mod */
  onTestModuleStart(mod) {
    const prev = this.inFlight.get(this.name(mod));
    this.inFlight.set(this.name(mod), {
      startedAt: prev?.startedAt ?? Date.now(),
      phase: 'running',
    });
    this.flush();
  }

  /** @param {{ moduleId?: string, relativeModuleId?: string }} mod */
  onTestModuleEnd(mod) {
    const started = this.inFlight.get(this.name(mod))?.startedAt;
    if (started !== undefined && mod.moduleId) {
      const ms = Date.now() - started;
      this.durations[mod.moduleId] = Math.max(this.durations[mod.moduleId] ?? 0, ms);
    }
    this.inFlight.delete(this.name(mod));
    this.flush();
  }

  onTestRunEnd() {
    const file = process.env.VITEST_FILE_DURATIONS;
    if (!file) return;
    try {
      writeFileSync(file, JSON.stringify(this.durations));
    } catch {
      // best effort: without it the shards fall back to the JSON report's times
    }
  }

  flush() {
    const file = process.env.VITEST_HANG_STATE;
    if (!file) return;
    try {
      const running = [...this.inFlight].map(([name, s]) => ({
        file: name,
        startedAt: s.startedAt,
        phase: s.phase,
      }));
      writeFileSync(file, JSON.stringify({ running }));
    } catch {
      // best effort: a state file that cannot be written must not fail the run
    }
  }
}
