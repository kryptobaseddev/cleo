/**
 * No-throw process probes, a leaf module (no workspace imports) so low-level store
 * modules can share it without import cycles (T13258).
 *
 * @module store/pid-alive
 */

import { readFileSync } from 'node:fs';
import { uptime } from 'node:os';

/**
 * Whether a process exists on this machine (`process.kill(pid, 0)`: signal 0
 * sends nothing), mirrors gc/daemon.ts.
 *
 * @param pid - Process id on this machine.
 * @returns `true` when the process exists (EPERM counts: it exists, not ours).
 */
export function isPidAlive(pid: number): boolean {
  return probePidLiveness(pid) === 'alive';
}

/**
 * Probe with signal zero. Callers reclaiming a lock need confirmed absence,
 * whereas the boolean API above only reports confirmed presence.
 * @param pid - A validated process id on this machine.
 * @returns Only ESRCH establishes exit. EPERM confirms a live process.
 */
export function probePidLiveness(pid: number): 'alive' | 'gone' | 'unknown' {
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return 'gone';
    return code === 'EPERM' ? 'alive' : 'unknown';
  }
}

/**
 * The `starttime` field (22) of a `/proc/<pid>/stat` line, in clock ticks
 * since boot, or `null` when the line does not parse.
 *
 * Field 2, `comm`, is the parenthesised process name and may itself contain
 * spaces and parentheses: Node and npm set it from `process.title`, so an MCP
 * server reads `(npm exec @playw)`. Splitting the whole line on spaces shifted
 * every later field and read the wrong number as the start time (T13146). The
 * fields after `comm` begin after its LAST `)`.
 *
 * @param stat - the contents of `/proc/<pid>/stat`.
 *
 * @example
 * ```ts
 * procStatStartTicks('42 (npm exec @playw) S 1 42 42 0 -1 4194560 ' + '0 '.repeat(13) + '12345 …');
 * ```
 * @task T13146
 */
export function procStatStartTicks(stat: string): number | null {
  const close = stat.lastIndexOf(')');
  if (close < 0) return null;
  // Fields 3.. after comm: state is field 3, so starttime (22) is index 19.
  const rest = stat
    .slice(close + 1)
    .trim()
    .split(/\s+/);
  const ticks = Number.parseInt(rest[19] ?? '', 10);
  return Number.isFinite(ticks) && ticks > 0 ? ticks : null;
}

/**
 * Approximate process start time as Unix epoch ms by reading
 * `/proc/<pid>/stat` field 22 (starttime in clock ticks since boot) and
 * `/proc/uptime` (seconds since boot).
 *
 * A clock step moves the answer: it is derived from the current wall clock.
 *
 * @param pid - Process id on this machine.
 * @returns The start time, or 0 on failure (treated conservatively as "zero age").
 */
export function estimateProcessStartMs(pid: number): number {
  try {
    const startTicks = procStatStartTicks(readFileSync(`/proc/${pid}/stat`, 'utf-8'));
    if (startTicks === null) return 0;
    const uptimeSec = Number.parseFloat(readFileSync('/proc/uptime', 'utf-8').split(' ')[0] ?? '0');
    if (!Number.isFinite(uptimeSec) || uptimeSec <= 0) return 0;
    const clkTck = 100; // USER_HZ on Linux x86_64
    const bootEpochMs = Date.now() - uptimeSec * 1000;
    return bootEpochMs + (startTicks / clkTck) * 1000;
  } catch {
    return 0;
  }
}

/**
 * When this machine booted, from its uptime and the wall clock.
 *
 * A sandbox can refuse the uptime, as that of Codex on macOS does (T16665). Then nothing
 * is known of the boot: a caller never judges a process, job or session by it.
 *
 * @returns Epoch milliseconds, or `null` when the system does not say.
 */
export function hostBootMs(): number | null {
  try {
    const at = Date.now() - uptime() * 1000;
    return Number.isFinite(at) ? at : null;
  } catch {
    return null;
  }
}
