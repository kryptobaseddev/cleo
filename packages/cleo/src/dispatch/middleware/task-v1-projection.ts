/**
 * Canonical local dispatch to AgentMBX task/v1 reverse projection (T14981).
 * The operation-specific mapping and signed in-process transport stay lazy.
 */

import { getProjectRoot } from '@cleocode/core/project-scope';
import type { DispatchRequest, DispatchResponse, Middleware } from '../types.js';

/** One projection call; tests inject this port instead of opening a mailbox. */
export type TaskV1ProjectionEmit = (
  request: DispatchRequest,
  response: DispatchResponse,
  projectRoot: string,
) => Promise<void>;

const PROJECTED_OPERATIONS = new Set([
  'tasks.claim',
  'tasks.start',
  'tasks.unclaim',
  'tasks.stop',
  'tasks.update',
  'tasks.add-batch',
  'tasks.complete',
  'check.review.packet',
  'check.review.verdict',
]);

/** Emit durable signed task facts after their canonical CLEO result exists. */
export function createTaskV1Projection(emit?: TaskV1ProjectionEmit): Middleware {
  return async (request, next) => {
    const response = await next();
    if (!PROJECTED_OPERATIONS.has(`${request.domain}.${request.operation}`)) return response;
    if (!emit && process.env.CLEO_AGENTMBX_DISABLE === '1') return response;
    if (
      !emit &&
      request.domain === 'tasks' &&
      request.operation === 'update' &&
      request.params?.status !== 'blocked' &&
      request.params?.status !== 'pending'
    ) {
      return response;
    }
    try {
      if (emit) await emit(request, response, getProjectRoot());
      else {
        const { emitLocalTaskV1Projection } = await import(
          '@cleocode/runtime/gateway/mcp/task-v1-emitter'
        );
        await emitLocalTaskV1Projection(request, response, getProjectRoot());
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const { getLogger } = await import('@cleocode/core/logger');
      getLogger('task-v1').warn(
        { error: reason },
        'task/v1 reverse projection failed; the CLEO result is unchanged',
      );
      // A claim by an agent without a mailbox address never becomes a notice: nothing was refused,
      // and to warn on each such claim would say so also when nobody else works on the task.
      if (!(error instanceof Error && error.name === 'UnaddressedHolderError')) {
        const { pushWarning } = await import('@cleocode/core/output');
        pushWarning({
          // @sync-invariant none:local-only the command is done; only the notice about it was not delivered
          code: 'W_TASK_NOTICE_FAILED',
          message: `The agents working on the task were not told of this change: ${reason}`,
        });
      }
    }
    return response;
  };
}
