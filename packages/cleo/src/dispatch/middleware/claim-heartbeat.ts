/**
 * Session activity heartbeat middleware (T12502 · T12540 · epic T12497).
 *
 * Except for session.resume, a successful MUTATION is the bound session's activity, so
 * after one succeeds this middleware runs ONE heartbeat for the session: it
 * refreshes the session's `lastActivity` (throttled to once a minute, T12540)
 * and extends every claim lease the session holds (T12502). A task claim is a
 * lease that lapses unless the holder keeps working; a crashed or abandoned
 * agent stops mutating, its leases expire and its `lastActivity` goes stale,
 * so liveness checks and `session gc` can tell it from a long-running agent
 * that is still working.
 *
 * A READ by a bound session is activity too (T14546): a worker waiting on CI
 * or a review round makes no mutation for longer than a lease, and its claim
 * lapsed while its dispatch was live. So a bound session's read runs the
 * heartbeat BEFORE it dispatches, and the renewer extends only a lease whose
 * time is half gone: a resuming worker reads its claim as live, and a session
 * whose leases are fresh pays one indexed read and no write. A failed renewal
 * never fails the command.
 *
 * Bounding the wait: the store is node:sqlite, which is SYNCHRONOUS — a write
 * stuck behind another connection's lock blocks the event loop, so no timer
 * here can interrupt it. The real bound therefore lives in the store: the
 * renewal lowers `busy_timeout` to a few tens of milliseconds for its one
 * statement and skips the beat on `SQLITE_BUSY` (`runHeartbeatWrite`).
 * The budget below only caps ASYNCHRONOUS waits (e.g. opening the store).
 *
 * @task T12502
 */

import type { DispatchRequest, DispatchResponse, Middleware } from '../types.js';

/**
 * The longest a response waits on the ASYNCHRONOUS part of its heartbeat, in
 * milliseconds. It cannot interrupt a synchronous SQLite lock wait — the
 * store bounds that itself with a short `busy_timeout` and skips a contended
 * beat — so it only guards against a renewal that stalls between awaits.
 */
export const CLAIM_HEARTBEAT_BUDGET_MS = 250;

/**
 * Pure-read claim operations the read-side heartbeat must skip (T14863 review).
 * A lease view is how a holder learns its lease lapsed; renewing first would
 * extend a stale lease or revive an expired one and report it live. The project
 * board must also observe leases unchanged, even on invalid input (T15277).
 */
export const HEARTBEAT_EXEMPT_READS: ReadonlySet<string> = new Set([
  'tasks.claim.show',
  'session.board',
  'session.job.list',
]);

/**
 * Whether a request is a pure-read claim operation: no heartbeat, no write.
 *
 * @param req - The request (only gateway, domain and operation are read).
 * @returns true for a query listed in {@link HEARTBEAT_EXEMPT_READS}.
 * @task T14863
 */
export function isPureReadClaimOp(
  req: Pick<DispatchRequest, 'gateway' | 'domain' | 'operation'>,
): boolean {
  return req.gateway === 'query' && HEARTBEAT_EXEMPT_READS.has(req.domain + '.' + req.operation);
}

/**
 * Create the claim heartbeat.
 *
 * @param renew - Runs the session's heartbeat in the request's project: activity + leases
 *   after a mutation, stale leases only before a read (it is told which by `req.gateway`).
 * @param budgetMs - Upper bound on how long the response waits for the renewal.
 * @returns A middleware that renews the caller's claim leases before its reads and after its
 *   successful mutations.
 * @task T12502
 * @task T14546
 */
export function createClaimHeartbeat(
  renew: (req: DispatchRequest, sessionId: string, output: AbortSignal) => Promise<void>,
  budgetMs: number = CLAIM_HEARTBEAT_BUDGET_MS,
): Middleware {
  // Best-effort: a heartbeat must never fail the command it serves. The race
  // caps async stalls only; lock waits are bounded in the store.
  const beat = async (req: DispatchRequest, sessionId: string): Promise<void> => {
    const output = new AbortController();
    const renewal = renew(req, sessionId, output.signal).catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        // The lease can finish in the background. No late warning may enter the next response.
        output.abort();
        resolve();
      }, budgetMs);
      timer.unref?.();
    });
    await Promise.race([renewal, budget]);
    if (timer) clearTimeout(timer);
  };
  return async (
    req: DispatchRequest,
    next: () => Promise<DispatchResponse>,
  ): Promise<DispatchResponse> => {
    // Resume marks the target active itself. A second beat could renew the previous caller's leases.
    if (req.gateway === 'mutate' && req.domain === 'session' && req.operation === 'resume')
      return next();
    const sessionId = req.sessionId;
    if (req.gateway === 'query' && sessionId && !isPureReadClaimOp(req)) await beat(req, sessionId);
    const response = await next();
    if (req.gateway === 'mutate' && response.success && sessionId) await beat(req, sessionId);
    return response;
  };
}
