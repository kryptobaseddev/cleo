/** Take a nonblocking per-path guard, returning its release function or null on contention. */
export function warmGuard(path: string): (() => void) | null;
