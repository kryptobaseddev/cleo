/**
 * Lease refusal middleware (T15932).
 *
 * Many reads survive the failure of one section. When a section failed because
 * another process holds the store's writer lease, the answer lacks data that
 * exists, and agents act on what a read shows (the lead board, focus, next, a
 * task). So a query that met such a refusal fails with `E_LEASE_UNAVAILABLE`
 * and its fix, whatever its handler returned. A mutation keeps its result, since
 * it may have written, and carries the `W_LEASE_UNAVAILABLE` warning instead.
 * So do the health checks, which must still report on a busy store.
 *
 * Sits innermost, so only the handler's own reads count.
 *
 * @module dispatch/middleware/lease-refusal
 * @task T15932
 */

import { failOnLeaseRefusal, LeaseUnavailableError } from '@cleocode/core/store/writer-lease';
import type { DispatchNext, DispatchRequest, DispatchResponse, Middleware } from '../types.js';

/** Queries that inspect the store's own state (`domain.operation`). */
const ANSWERS_WHEN_BUSY: ReadonlySet<string> = new Set([
  'admin.health',
  'admin.smoke',
  'diagnostics.status',
]);

/**
 * Create the lease refusal middleware.
 *
 * @returns A middleware that fails a query whose data a lease holder withheld.
 */
export function createLeaseRefusal(): Middleware {
  return async (req: DispatchRequest, next: DispatchNext): Promise<DispatchResponse> => {
    if (req.gateway !== 'query' || ANSWERS_WHEN_BUSY.has(`${req.domain}.${req.operation}`)) {
      return next();
    }
    const startedAt = Date.now();
    try {
      return await failOnLeaseRefusal(next);
    } catch (error) {
      if (!(error instanceof LeaseUnavailableError)) throw error;
      return {
        success: false,
        meta: {
          gateway: req.gateway,
          domain: req.domain,
          operation: req.operation,
          source: req.source,
          requestId: req.requestId,
          timestamp: new Date().toISOString(),
          duration_ms: Date.now() - startedAt,
        },
        error: {
          // @sync-invariant none:local-only a read refused because another local process holds the store writes nothing
          code: error.codeName,
          exitCode: error.code,
          message: error.message,
          retryable: true,
          ...(error.fix ? { fix: error.fix } : {}),
          ...(error.details ? { details: error.details } : {}),
        },
      };
    }
  };
}
