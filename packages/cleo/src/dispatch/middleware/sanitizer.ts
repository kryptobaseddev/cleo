import { sanitizeParams as legacySanitizeParams, SecurityError } from '../lib/security.js';
import type { DispatchNext, DispatchRequest, DispatchResponse, Middleware } from '../types.js';

/**
 * Creates a middleware that sanitizes incoming request parameters.
 * Uses the canonical sanitization logic from security.ts to handle
 * Task IDs, paths, string lengths, and enum validation.
 *
 * @remarks
 * If sanitization fails (e.g. path traversal detected, invalid task ID format),
 * the middleware short-circuits the pipeline and returns an error response with
 * code `E_VALIDATION_FAILED` (exit code 6). Otherwise, the sanitized params
 * replace the originals on the request object before calling `next()`.
 *
 * @param getProjectRoot - Optional function to resolve the current project root for path sanitization
 * @returns Middleware function that sanitizes request params
 *
 * @example
 * ```typescript
 * import { createSanitizer } from './sanitizer.js';
 *
 * const sanitizer = createSanitizer(() => process.cwd());
 * ```
 */
export function createSanitizer(getProjectRoot?: () => string): Middleware {
  return async (req: DispatchRequest, next: DispatchNext): Promise<DispatchResponse> => {
    if (req.params) {
      try {
        const root = getProjectRoot ? getProjectRoot() : undefined;
        const remote = req.source !== 'cli';
        req.params = legacySanitizeParams(req.params, root, {
          domain: req.domain,
          operation: req.operation,
          remote,
          // Loaded for the calls that need it only: the module brings zod with it.
          ...(remote && req.params['evidence'] !== undefined
            ? {
                parseEvidence: (await import('@cleocode/contracts/evidence-atom-schema.js'))
                  .parseEvidenceString,
              }
            : {}),
        });
      } catch (error) {
        // T14867 AC3: a refused `tasks.add` (invalid status/priority, title over
        // 200 characters) is stopped here, before addTask, so its envelope gets
        // the caller's own command with the refused flag corrected.
        let fix: string | undefined;
        if (req.domain === 'tasks' && req.operation === 'add' && error instanceof SecurityError) {
          const { buildSanitizerAddRetry } = await import(
            '@cleocode/core/tasks/add-retry-command.js'
          );
          fix = buildSanitizerAddRetry(req.params ?? {}, error.field, error.code);
        }
        return {
          meta: {
            gateway: req.gateway,
            domain: req.domain,
            operation: req.operation,
            timestamp: new Date().toISOString(),
            duration_ms: 0,
            source: req.source,
            requestId: req.requestId,
          },
          success: false,
          error: {
            code: 'E_VALIDATION_FAILED',
            exitCode: 6, // VALIDATION_ERROR
            message: error instanceof Error ? error.message : String(error),
            ...(fix !== undefined ? { fix } : {}),
          },
        };
      }
    }

    return next();
  };
}
