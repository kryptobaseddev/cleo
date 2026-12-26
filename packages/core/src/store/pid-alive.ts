/**
 * No-throw pid-liveness probe, a leaf module (no imports) so low-level store
 * modules can share it without import cycles (T13258).
 *
 * @module store/pid-alive
 */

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
