/** Take a nonblocking per-path guard, returning its release function or null on contention. */
export function warmGuard(path: string): (() => void) | null;

/** Whether a daemon answers. Only a missing or refused socket is safe to replace. */
export function socketIsLive(socketPath: string): Promise<boolean>;
