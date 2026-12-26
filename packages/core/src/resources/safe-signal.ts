/**
 * The one guard every process-group kill goes through (T14906, T14907).
 *
 * `process.kill(0, sig)` signals the caller's whole group, and `process.kill(-pid, sig)` with the caller's own
 * group (or 1) signals the test runner, the shell that started it, or every process the user owns.
 * One empty read became `Number('') === 0` and killed a CI runner step. Every site that
 * kills a group by a pid it read or was handed must refuse those targets first.
 *
 * @task T14906
 * @task T14907
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

/** The group id of pid from ps, or null when unknown. */
function psPgid(pid: number): number | null {
  try {
    const n = Number(
      execFileSync('ps', ['-o', 'pgid=', '-p', String(pid)], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim(),
    );
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

/**
 * This process's own group id (T14906): from /proc on Linux, else ps; null when unknown.
 * Read independently of a caller-supplied group id so the signal guard holds even when
 * that seam is faked or ps fails.
 */
export function ownProcessGroup(): number | null {
  try {
    const stat = readFileSync('/proc/self/stat', 'utf8');
    // pid (comm) state ppid pgrp ...; comm may hold spaces, so split after its closing paren.
    const pgrp = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2]);
    if (Number.isInteger(pgrp) && pgrp > 0) return pgrp;
  } catch {
    // not Linux
  }
  return psPgid(process.pid);
}

/**
 * Whether the caller may send a signal to target, a pid or a negated group (T14906).
 *
 * Never 0 or a non-integer (process.kill(0) signals the caller's whole group: one empty read
 * turned into Number('') === 0 killed the CI runner step that ran the tests), never 1 or -1
 * (init, and every process the user owns), never this process, and never this process's own
 * group or its leader. A worker is always spawned as the leader of its own group, so a target
 * in the caller's group is never a recorded worker.
 *
 * @param target - The pid, or the negated process group, about to be signalled.
 * @param self - This process's pid and group (null when the group is unknown).
 * @returns Whether the signal may be sent.
 * @task T14906
 */
export function isSafeSignalTarget(
  target: number,
  self: { readonly pid: number; readonly pgid: number | null },
): boolean {
  if (!Number.isInteger(target)) return false;
  const id = Math.abs(target);
  if (id <= 1) return false;
  if (id === self.pid) return false;
  if (self.pgid !== null && id === self.pgid) return false;
  return true;
}

/**
 * Whether the group led by pid may be signalled (T14909): an integer above 1 that is not this
 * process, this process's own group, or init. For sites that keep their own error handling
 * (ESRCH or EPERM mapping) around the signal and only need the guard.
 *
 * @param pid - The group leader's pid (positive; the group is -pid).
 * @returns Whether a group signal to -pid is safe to send.
 * @example
 * ```ts
 * if (canSignalGroup(pgid)) process.kill(-pgid, 'SIGTERM');
 * ```
 * @task T14909
 */
export function canSignalGroup(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  return isSafeSignalTarget(-pid, { pid: process.pid, pgid: ownProcessGroup() });
}

/**
 * Send a signal to the process group led by pid, unless the target is unsafe.
 *
 * Refuses (returns false, sends nothing) when {@link isSafeSignalTarget} does. A group already gone
 * (ESRCH) counts as sent; any other error propagates for the caller to report.
 *
 * @param pid - The group leader's pid (positive; the group is -pid).
 * @param sig - The signal to send.
 * @returns true when the signal was sent or the group was already gone, false when refused.
 * @example
 * ```ts
 * if (!killProcessGroup(child.pid, 'SIGKILL')) diagnostics.push('refused');
 * ```
 * @task T14907
 */
export function killProcessGroup(pid: number, sig: NodeJS.Signals): boolean {
  if (!canSignalGroup(pid)) return false;
  try {
    process.kill(-pid, sig);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err;
  }
  return true;
}
