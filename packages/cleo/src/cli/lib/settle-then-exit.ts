/**
 * The CLI's error exit: settle best-effort writes, then exit (T13164).
 *
 * The error paths print the error envelope and end the process with
 * `process.exit(code)`, which kills whatever is still pending and skips
 * `beforeExit`. A failed mutation's audit row (now written before the dispatcher
 * returns), its tracked hook dispatches and its buffered telemetry event were
 * all lost that way. `settleBeforeExit` waits for tracked producers within the
 * shutdown deadline and flushes telemetry; it closes nothing, so it is safe
 * where `process.exit` is stubbed.
 *
 * Inside the warm daemon (T15090) the exit ends only the current request:
 * `process.exit` there is the daemon's per-request exit, while core's
 * `exitProcess` would strip the daemon's signal handlers and stop the worker
 * threads every later request shares.
 *
 * @module
 * @task T13164
 */

/**
 * `WARM_DAEMON_FLAG` of `../warm/protocol.ts`, read through its registered
 * key: this module also runs as bare TypeScript (its test), where a static
 * import of a sibling `.js` does not resolve. `warm.test.ts` proves the two agree.
 */
const WARM_DAEMON_FLAG = Symbol.for('cleocode.cli.warmDaemon');

/**
 * Whether this process is the warm CLI daemon (T15090). Read here, not from
 * `../warm/protocol.ts`, so the CLI entry's static graph gains no module for
 * it (gate 39, T15126).
 *
 * @returns `true` inside `bin/warm-daemon.js`.
 */
export function isWarmDaemonProcess(): boolean {
  return Reflect.get(globalThis, WARM_DAEMON_FLAG) === true;
}

/**
 * Settle the CLI's best-effort writes, then exit with `code`.
 *
 * @param code - Process exit code.
 * @param settle - Settles pending work; core `settleBeforeExit` by default.
 * @param exit - Ends the process; core `exitProcess` by default, which stops
 *   tracked worker threads within a deadline so `process.exit` cannot hang
 *   joining a wedged one (T14670).
 * @returns Never, when `exit` ends the process.
 *
 * @example
 * ```ts
 * cliError(message, exitCode, details);
 * await settleThenExit(exitCode);
 * ```
 */
export async function settleThenExit(
  code: number,
  settle: () => Promise<unknown> = settleWithCore,
  exit: (code: number) => never | Promise<never> = exitWithCore,
): Promise<never> {
  // Set first: if the loop drains while the settle is pending, Node exits on
  // its own with process.exitCode, and a failed command must never exit 0.
  process.exitCode = code;
  try {
    await settle();
  } catch {
    // Settling is best effort; the exit code stands.
  }
  return await exit(code);
}

/** Core's settle, loaded on demand from its leaf module (no barrel). */
async function settleWithCore(): Promise<number> {
  const { settleBeforeExit } = await import('@cleocode/core/shutdown');
  return settleBeforeExit();
}

/**
 * Core's bounded exit (T14670), loaded on demand from its leaf module. In the
 * warm daemon, the request's own exit instead (T15090).
 */
async function exitWithCore(code: number): Promise<never> {
  if (isWarmDaemonProcess()) return process.exit(code);
  try {
    const { exitProcess } = await import('@cleocode/core/shutdown-deadline');
    return await exitProcess(code);
  } catch {
    return process.exit(code);
  }
}
